import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { afterEach, describe, expect, it } from "vitest";
import {
  authorizeClusterAccess,
  intersectMiniToolsets,
  isAllowedMiniAgentMethod,
  isAllowedMiniGatewayTool,
  isAllowedMiniUpstreamTransport,
  validateAccessModeTransition,
  verifyLiveCredential
} from "../src/mini/mini-policy.js";
import {
  assertMiniSpawnAllowed,
  assertNoWorkersEnvVars,
  isMiniSpawnBlocked,
  MiniRuntimeGuardError
} from "../src/mini/runtime-guard.js";
import {
  MiniStorageError,
  StorageQuotaLedger,
  resolveContainedTenantPath,
  roundUpToStorageBlock
} from "../src/mini/storage-quota.js";
import { MiniHubError, TenantHub, type MiniSocketLike } from "../src/mini/tenant-hub.js";
import { MiniTenantManagerError, TenantManager } from "../src/mini/tenant-manager.js";
import { MiniRegistryError, TenantRegistry } from "../src/mini/tenant-registry.js";
import { serializeSafeBootJson } from "../src/shared/mini-contracts.js";
import {
  MAX_ON_DEMAND_GRANT_TTL_MS,
  MAX_REVOKED_DEVICES_PER_CLUSTER,
  MINI_WS_CLOSE_CODES,
  canonicalizeGmailForDuplicateHint,
  computeEffectiveClusterStatus,
  isSemverAtLeast,
  isValidMiniInnerDeviceId,
  normalizeMiniEmail,
  type MiniActorId,
  type MiniRevocationEvent
} from "../src/shared/mini-types.js";

const tempDirs: string[] = [];
const ADMIN_ACTOR = "admin:owner@example.com" as const;

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface FakeSocket extends MiniSocketLike {
  readyState: number;
  bufferedAmount: number;
  sent: string[];
  closedWith: Array<{ code: number; reason: string }>;
}

function createFakeSocket(bufferedAmount = 0): FakeSocket {
  const sock: FakeSocket = {
    readyState: 1,
    bufferedAmount,
    sent: [],
    closedWith: [],
    send(data: string) {
      sock.sent.push(data);
    },
    close(code: number, reason: string) {
      sock.readyState = 3;
      sock.closedWith.push({ code, reason });
    }
  };
  return sock;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe("mini-types and mini-contracts helpers", () => {
  it("normalizes valid emails and rejects whitespace, non-ASCII, and malformed input", () => {
    expect(normalizeMiniEmail("  Alice.Smith+tag@Example.COM ")).toBe("alice.smith+tag@example.com");
    expect(() => normalizeMiniEmail("alice smith@example.com")).toThrow();
    expect(() => normalizeMiniEmail("alíce@example.com")).toThrow();
    expect(() => normalizeMiniEmail("a@b@example.com")).toThrow();
    expect(() => normalizeMiniEmail(".alice@example.com")).toThrow();
    expect(() => normalizeMiniEmail("alice..bob@example.com")).toThrow();
  });

  it("folds dots/plus only for Gmail domains and never for arbitrary Workspace domains", () => {
    expect(canonicalizeGmailForDuplicateHint("a.l.i.c.e+work@gmail.com")).toBe("alice@gmail.com");
    expect(canonicalizeGmailForDuplicateHint("a.lice@googlemail.com")).toBe("alice@gmail.com");
    expect(canonicalizeGmailForDuplicateHint("a.lice+work@company.example")).toBeNull();
  });

  it("validates innerDeviceId strictly against traversal and nested namespace prefixes", () => {
    expect(isValidMiniInnerDeviceId("laptop-01.home_pc")).toBe(true);
    for (const bad of [".", "..", "a:b", "a/b", "a\\b", "ssh_box", "support_guest", "mini_abc"]) {
      expect(isValidMiniInnerDeviceId(bad)).toBe(false);
    }
  });

  it("compares semantic versions properly", () => {
    expect(isSemverAtLeast("0.5.0", "0.4.147")).toBe(true);
    expect(isSemverAtLeast("0.4.147", "0.4.147")).toBe(true);
    expect(isSemverAtLeast("0.4.147-rc.1", "0.4.147")).toBe(true);
    expect(isSemverAtLeast("0.4.146", "0.4.147")).toBe(false);
    expect(isSemverAtLeast("invalid", "0.4.0")).toBe(false);
  });

  it("escapes HTML-unsafe sequences inside serializeSafeBootJson", () => {
    const raw = serializeSafeBootJson({
      note: "</script><!-- danger -->\u2028\u2029&"
    });
    expect(raw).not.toContain("</script>");
    expect(raw).not.toContain("<!--");
    expect(raw).not.toContain("-->");
    expect(raw).not.toContain("\u2028");
    expect(raw).not.toContain("\u2029");
    expect(raw).not.toContain("&");
    expect(JSON.parse(raw)).toEqual({ note: "</script><!-- danger -->\u2028\u2029&" });
  });
});

describe("TenantRegistry lifecycle, revocations, quotas, and crash safety", () => {
  it("handles invite-only Google login pinning, Gmail hint, and identity drift rejection", async () => {
    const dir = await makeTempDir("nomsod-mini-reg-");
    const reg = await TenantRegistry.open({
      dataDir: dir,
      blockedEmails: ["blocked@example.com"],
      presenceFlushMs: 0
    });
    try {
      const invite = await reg.inviteUser({
        email: "Alice.User@gmail.com",
        displayName: "Alice",
        initialSlug: "home",
        actorId: ADMIN_ACTOR,
        nowMs: 1_000
      });
      expect(invite.user.status).toBe("invited");
      expect(invite.cluster.status).toBe("pending_activation");
      expect(invite.user.defaultClusterId).toBe(invite.cluster.clusterId);
      expect(invite.gmailDuplicateEmails).toEqual([]);

      const secondInvite = await reg.inviteUser({
        email: "aliceuser+second@gmail.com",
        displayName: "Alice Two",
        initialSlug: "work",
        actorId: ADMIN_ACTOR,
        nowMs: 1_100
      });
      expect(secondInvite.gmailDuplicateEmails).toEqual(["alice.user@gmail.com"]);

      await expect(
        reg.completeVerifiedGoogleLogin({
          email: "stranger@gmail.com",
          googleSub: "sub-stranger",
          emailVerified: true,
          nowMs: 2_000
        })
      ).rejects.toMatchObject({ code: "access_denied", httpStatus: 403 });

      await expect(
        reg.completeVerifiedGoogleLogin({
          email: "alice.user@gmail.com",
          googleSub: "sub-alice",
          emailVerified: false,
          nowMs: 2_000
        })
      ).rejects.toMatchObject({ code: "email_unverified", httpStatus: 403 });

      await expect(
        reg.completeVerifiedGoogleLogin({
          email: "blocked@example.com",
          googleSub: "sub-blocked",
          emailVerified: true,
          nowMs: 2_000
        })
      ).rejects.toMatchObject({ code: "access_denied", httpStatus: 403 });

      const firstLogin = await reg.completeVerifiedGoogleLogin({
        email: "ALICE.USER@gmail.com",
        googleSub: "sub-alice-1",
        emailVerified: true,
        nowMs: 2_500
      });
      expect(firstLogin.firstActivation).toBe(true);
      expect(firstLogin.user.status).toBe("active");
      expect(firstLogin.user.googleSub).toBe("sub-alice-1");
      expect(firstLogin.activatedClusterIds).toEqual([invite.cluster.clusterId]);

      await expect(
        reg.completeVerifiedGoogleLogin({
          email: "aliceuser+second@gmail.com",
          googleSub: "sub-alice-1",
          emailVerified: true,
          nowMs: 2_600
        })
      ).rejects.toMatchObject({ code: "google_sub_already_bound", httpStatus: 409 });

      await expect(
        reg.completeVerifiedGoogleLogin({
          email: "alice.user@gmail.com",
          googleSub: "sub-hijack",
          emailVerified: true,
          nowMs: 2_700
        })
      ).rejects.toMatchObject({ code: "identity_mismatch", httpStatus: 403 });

      await expect(reg.deleteUnverifiedInvite(invite.user.userId)).rejects.toMatchObject({
        code: "cannot_delete_verified_user",
        httpStatus: 409
      });
      await reg.deleteUnverifiedInvite(secondInvite.user.userId);
      expect(reg.findUserById(secondInvite.user.userId)).toBeNull();
    } finally {
      await reg.close();
    }
  });

  it("preserves independent cluster status on suspend, keeps invited safe on resume, and cascades terminal revoke", async () => {
    const dir = await makeTempDir("nomsod-mini-status-");
    const events: MiniRevocationEvent[] = [];
    const reg = await TenantRegistry.open({
      dataDir: dir,
      onRevocation: ev => events.push(ev),
      presenceFlushMs: 0
    });
    try {
      const pending = await reg.inviteUser({
        email: "pending@example.com",
        displayName: "Pending",
        initialSlug: "p1",
        actorId: ADMIN_ACTOR,
        nowMs: 1_000
      });
      await reg.setUserStatus({
        userId: pending.user.userId,
        status: "suspended",
        actorId: ADMIN_ACTOR,
        nowMs: 1_100
      });
      const resumedPending = await reg.setUserStatus({
        userId: pending.user.userId,
        status: "active",
        actorId: ADMIN_ACTOR,
        nowMs: 1_200
      });
      expect(resumedPending.status).toBe("invited");
      expect(resumedPending.googleSub).toBeNull();

      const { user, cluster: c1 } = await reg.inviteUser({
        email: "bob@example.com",
        displayName: "Bob",
        initialSlug: "c1",
        actorId: ADMIN_ACTOR,
        nowMs: 2_000
      });
      await reg.completeVerifiedGoogleLogin({
        email: "bob@example.com",
        googleSub: "sub-bob",
        emailVerified: true,
        nowMs: 2_100
      });
      const c2 = await reg.createCluster({
        ownerUserId: user.userId,
        slug: "c2",
        displayName: "Second",
        actorId: ADMIN_ACTOR,
        nowMs: 2_200
      });

      // Ownership mismatch fails with 404.
      await expect(
        reg.setClusterStatus({
          userId: pending.user.userId,
          clusterId: c1.clusterId,
          status: "suspended",
          actorId: ADMIN_ACTOR,
          nowMs: 2_250
        })
      ).rejects.toMatchObject({ httpStatus: 404 });

      // Independently suspend c2.
      await reg.setClusterStatus({
        userId: user.userId,
        clusterId: c2.clusterId,
        status: "suspended",
        actorId: ADMIN_ACTOR,
        nowMs: 2_300
      });
      const suspendedUser = await reg.setUserStatus({
        userId: user.userId,
        status: "suspended",
        actorId: ADMIN_ACTOR,
        nowMs: 2_400
      });
      expect(suspendedUser.minTokenSeq).toBeGreaterThan(0);
      expect(suspendedUser.userTokenVersion).toBe(2);
      expect(events.at(-1)?.kind).toBe("user_suspended");
      expect(events.at(-1)?.closeCode).toBe(MINI_WS_CLOSE_CODES.CLUSTER_SUSPENDED);
      expect(reg.findClusterById(c1.clusterId)?.status).toBe("active");
      expect(computeEffectiveClusterStatus(reg.findClusterById(c1.clusterId)!, suspendedUser, 2_400)).toBe(
        "suspended"
      );

      // Resuming user keeps c2 suspended.
      await reg.setUserStatus({
        userId: user.userId,
        status: "active",
        actorId: ADMIN_ACTOR,
        nowMs: 2_500
      });
      expect(reg.findClusterById(c1.clusterId)?.status).toBe("active");
      expect(reg.findClusterById(c2.clusterId)?.status).toBe("suspended");

      // Suspending default cluster keeps defaultClusterId pinned; revoking clears to null without reassigning.
      await reg.setClusterStatus({
        userId: user.userId,
        clusterId: c1.clusterId,
        status: "suspended",
        actorId: ADMIN_ACTOR,
        nowMs: 2_600
      });
      expect(reg.findUserById(user.userId)?.defaultClusterId).toBe(c1.clusterId);
      await reg.setClusterStatus({
        userId: user.userId,
        clusterId: c1.clusterId,
        status: "revoked",
        actorId: ADMIN_ACTOR,
        nowMs: 2_700
      });
      expect(reg.findUserById(user.userId)?.defaultClusterId).toBeNull();

      // Terminal user revoke cascades to owned clusters/memberships and lets email be re-invited under a fresh userId.
      const revoked = await reg.setUserStatus({
        userId: user.userId,
        status: "revoked",
        actorId: ADMIN_ACTOR,
        nowMs: 2_800
      });
      expect(revoked.status).toBe("revoked");
      expect(revoked.defaultClusterId).toBeNull();
      expect(reg.findClusterById(c2.clusterId)?.status).toBe("revoked");
      expect(reg.getMembership(user.userId, c2.clusterId)?.status).toBe("removed");

      await expect(
        reg.setUserStatus({
          userId: user.userId,
          status: "active",
          actorId: ADMIN_ACTOR,
          nowMs: 2_900
        })
      ).rejects.toMatchObject({ code: "user_revoked_terminal", httpStatus: 409 });

      const reinvited = await reg.inviteUser({
        email: "bob@example.com",
        displayName: "Bob Reborn",
        initialSlug: "c1",
        actorId: ADMIN_ACTOR,
        nowMs: 3_000
      });
      expect(reinvited.user.userId).not.toBe(user.userId);
    } finally {
      await reg.close();
    }
  });

  it("enforces resetUserSub re-bind TTL auto-suspension on both login and sweepExpiredRebinds", async () => {
    const dir = await makeTempDir("nomsod-mini-rebind-");
    const events: MiniRevocationEvent[] = [];
    const reg = await TenantRegistry.open({
      dataDir: dir,
      onRevocation: ev => events.push(ev),
      presenceFlushMs: 0
    });
    try {
      const a = await reg.inviteUser({
        email: "a@example.com",
        displayName: "A",
        initialSlug: "a",
        actorId: ADMIN_ACTOR,
        nowMs: 1_000
      });
      const b = await reg.inviteUser({
        email: "b@example.com",
        displayName: "B",
        initialSlug: "b",
        actorId: ADMIN_ACTOR,
        nowMs: 1_000
      });
      await reg.completeVerifiedGoogleLogin({
        email: "a@example.com",
        googleSub: "sub-a",
        emailVerified: true,
        nowMs: 2_000
      });
      await reg.completeVerifiedGoogleLogin({
        email: "b@example.com",
        googleSub: "sub-b",
        emailVerified: true,
        nowMs: 2_000
      });

      const resetA = await reg.resetUserSub({
        userId: a.user.userId,
        reason: "workspace migration",
        actorId: ADMIN_ACTOR,
        rebindTtlMs: 60_000,
        nowMs: 10_000
      });
      expect(resetA.previousGoogleSub).toBe("sub-a");
      expect(resetA.user.googleSub).toBeNull();
      expect(resetA.user.status).toBe("invited");
      expect(resetA.user.rebindExpiresAtMs).toBe(70_000);
      expect(events.at(-1)?.kind).toBe("user_sub_reset");

      await expect(
        reg.completeVerifiedGoogleLogin({
          email: "a@example.com",
          googleSub: "sub-a-new",
          emailVerified: true,
          nowMs: 70_001
        })
      ).rejects.toMatchObject({ code: "user_suspended", httpStatus: 403 });
      expect(reg.findUserById(a.user.userId)?.status).toBe("suspended");

      await reg.resetUserSub({
        userId: b.user.userId,
        reason: "rebind test",
        actorId: ADMIN_ACTOR,
        rebindTtlMs: 60_000,
        nowMs: 10_000
      });
      const swept = await reg.sweepExpiredRebinds(75_000);
      expect(swept).toEqual([b.user.userId]);
      expect(reg.findUserById(b.user.userId)?.status).toBe("suspended");
    } finally {
      await reg.close();
    }
  });

  it("enforces single-use enroll tokens, revocationSeq invalidation, concurrent maxDevices, and tombstone pruning", async () => {
    const dir = await makeTempDir("nomsod-mini-enroll-");
    const reg = await TenantRegistry.open({ dataDir: dir, presenceFlushMs: 0 });
    try {
      const { user, cluster } = await reg.inviteUser({
        email: "dev@example.com",
        displayName: "Dev",
        initialSlug: "lab",
        actorId: ADMIN_ACTOR,
        quotas: { maxDevicesPerCluster: 2 },
        nowMs: 1_000
      });
      await reg.completeVerifiedGoogleLogin({
        email: "dev@example.com",
        googleSub: "sub-dev",
        emailVerified: true,
        nowMs: 1_500
      });

      const tokBeforeSuspend = await reg.createEnrollToken({
        userId: user.userId,
        clusterId: cluster.clusterId,
        actorId: user.userId as MiniActorId,
        nowMs: 2_000
      });
      await reg.setClusterStatus({
        userId: user.userId,
        clusterId: cluster.clusterId,
        status: "suspended",
        actorId: ADMIN_ACTOR,
        nowMs: 2_100
      });
      await reg.setClusterStatus({
        userId: user.userId,
        clusterId: cluster.clusterId,
        status: "active",
        actorId: ADMIN_ACTOR,
        nowMs: 2_200
      });
      await expect(
        reg.redeemEnrollToken({
          plaintextToken: tokBeforeSuspend.plaintextToken,
          innerDeviceId: "stale-pc",
          displayName: "Stale",
          platform: "win32",
          nowMs: 2_300
        })
      ).rejects.toMatchObject({ code: "enroll_token_revoked", httpStatus: 403 });

      const t1 = await reg.createEnrollToken({
        userId: user.userId,
        clusterId: cluster.clusterId,
        actorId: ADMIN_ACTOR,
        nowMs: 3_000
      });
      const t2 = await reg.createEnrollToken({
        userId: user.userId,
        clusterId: cluster.clusterId,
        actorId: ADMIN_ACTOR,
        nowMs: 3_000
      });
      const t3 = await reg.createEnrollToken({
        userId: user.userId,
        clusterId: cluster.clusterId,
        actorId: ADMIN_ACTOR,
        nowMs: 3_000
      });

      const outcomes = await Promise.allSettled([
        reg.redeemEnrollToken({
          plaintextToken: t1.plaintextToken,
          innerDeviceId: "pc-1",
          displayName: "PC 1",
          platform: "win32",
          nowMs: 3_100
        }),
        reg.redeemEnrollToken({
          plaintextToken: t2.plaintextToken,
          innerDeviceId: "pc-2",
          displayName: "PC 2",
          platform: "darwin",
          nowMs: 3_100
        }),
        reg.redeemEnrollToken({
          plaintextToken: t3.plaintextToken,
          innerDeviceId: "pc-3",
          displayName: "PC 3",
          platform: "linux",
          nowMs: 3_100
        })
      ]);
      expect(outcomes.filter(o => o.status === "fulfilled")).toHaveLength(2);
      expect(outcomes.filter(o => o.status === "rejected")).toHaveLength(1);

      // Single-use reuse must fail.
      await expect(
        reg.redeemEnrollToken({
          plaintextToken: t1.plaintextToken,
          innerDeviceId: "pc-replay",
          displayName: "Replay",
          platform: "linux",
          nowMs: 3_200
        })
      ).rejects.toMatchObject({ code: "enroll_token_used", httpStatus: 403 });

      // Revoke tombstones pruned past MAX_REVOKED_DEVICES_PER_CLUSTER (50).
      await reg.revokeDevice({
        userId: user.userId,
        clusterId: cluster.clusterId,
        innerDeviceId: "pc-1",
        actorId: ADMIN_ACTOR,
        nowMs: 4_000
      });
      await reg.revokeDevice({
        userId: user.userId,
        clusterId: cluster.clusterId,
        innerDeviceId: "pc-2",
        actorId: ADMIN_ACTOR,
        nowMs: 4_001
      });
      for (let i = 0; i < MAX_REVOKED_DEVICES_PER_CLUSTER + 3; i += 1) {
        const tok = await reg.createEnrollToken({
          userId: user.userId,
          clusterId: cluster.clusterId,
          actorId: ADMIN_ACTOR,
          nowMs: 5_000 + i
        });
        await reg.redeemEnrollToken({
          plaintextToken: tok.plaintextToken,
          innerDeviceId: `temp-${i}`,
          displayName: `Temp ${i}`,
          platform: "linux",
          nowMs: 5_000 + i
        });
        await reg.revokeDevice({
          userId: user.userId,
          clusterId: cluster.clusterId,
          innerDeviceId: `temp-${i}`,
          actorId: ADMIN_ACTOR,
          nowMs: 6_000 + i
        });
      }
      const revokedInCluster = reg
        .getSnapshot()
        .devices.filter(d => d.clusterId === cluster.clusterId && d.status === "revoked");
      expect(revokedInCluster).toHaveLength(MAX_REVOKED_DEVICES_PER_CLUSTER);
    } finally {
      await reg.close();
    }
  });

  it("enforces lockfile exclusivity, cleans orphan temp files, fails closed on corrupt registry, and flushes presence on close", async () => {
    const dir = await makeTempDir("nomsod-mini-crash-");
    const orphanTmp = path.join(dir, "registry.json.tmp.99999.1");
    await fs.writeFile(orphanTmp, "{partial", "utf8");

    const reg = await TenantRegistry.open({ dataDir: dir, presenceFlushMs: 0 });
    await expect(fs.access(orphanTmp)).rejects.toThrow();
    await expect(TenantRegistry.open({ dataDir: dir })).rejects.toMatchObject({
      code: "registry_locked",
      httpStatus: 409
    });
    reg.touchDeviceSeen("mini_000000000001:pc-1", 12_345);
    await reg.close();

    const presenceRaw = JSON.parse(await fs.readFile(path.join(dir, "presence.json"), "utf8"));
    expect(presenceRaw.deviceLastSeenAtMs["mini_000000000001:pc-1"]).toBe(12_345);

    const corruptBody = "{not-valid-json";
    await fs.writeFile(path.join(dir, "registry.json"), corruptBody, "utf8");
    await expect(TenantRegistry.open({ dataDir: dir })).rejects.toBeInstanceOf(MiniRegistryError);
    await expect(TenantRegistry.open({ dataDir: dir })).rejects.toMatchObject({
      code: "registry_corrupt",
      httpStatus: 500
    });
    expect(await fs.readFile(path.join(dir, "registry.json"), "utf8")).toBe(corruptBody);
  });
});

describe("mini-policy credential verification, accessMode transitions, and authorization", () => {
  it("keeps pre-suspension tokens rejected even after cluster resume and blocks cross-cluster replay", async () => {
    const dir = await makeTempDir("nomsod-mini-pol-");
    const reg = await TenantRegistry.open({ dataDir: dir, presenceFlushMs: 0 });
    try {
      const { user, cluster: c1 } = await reg.inviteUser({
        email: "carol@example.com",
        displayName: "Carol",
        initialSlug: "c1",
        actorId: ADMIN_ACTOR,
        nowMs: 1_000
      });
      await reg.completeVerifiedGoogleLogin({
        email: "carol@example.com",
        googleSub: "sub-carol",
        emailVerified: true,
        nowMs: 1_200
      });
      const c2 = await reg.createCluster({
        ownerUserId: user.userId,
        slug: "c2",
        displayName: "C2",
        actorId: ADMIN_ACTOR,
        nowMs: 1_300
      });
      const issuedAtSeq = reg.getSnapshot().revocationSeq;
      const claims = {
        tokenId: "tok-1",
        userId: user.userId,
        googleSub: "sub-carol",
        issuedAtSeq,
        userTokenVersion: 1,
        boundClusterId: c1.clusterId
      };

      expect(verifyLiveCredential(reg.getSnapshot(), c1.clusterId, claims, 1_500).ok).toBe(true);
      expect(verifyLiveCredential(reg.getSnapshot(), c2.clusterId, claims, 1_500)).toMatchObject({
        ok: false,
        httpStatus: 403,
        code: "token_cluster_mismatch"
      });

      await reg.setClusterStatus({
        userId: user.userId,
        clusterId: c1.clusterId,
        status: "suspended",
        actorId: ADMIN_ACTOR,
        nowMs: 2_000
      });
      await reg.setClusterStatus({
        userId: user.userId,
        clusterId: c1.clusterId,
        status: "active",
        actorId: ADMIN_ACTOR,
        nowMs: 2_100
      });
      expect(verifyLiveCredential(reg.getSnapshot(), c1.clusterId, claims, 2_200)).toMatchObject({
        ok: false,
        httpStatus: 401,
        code: "token_revoked"
      });
    } finally {
      await reg.close();
    }
  });

  it("enforces Decision 3a downgrade-only remote admin accessMode and Decision 2a single-owner lock", async () => {
    const nowMs = 10_000;
    expect(
      validateAccessModeTransition({
        callerKind: "admin-remote",
        currentMode: "managed",
        nextMode: "on-demand",
        nextExpiresAtMs: nowMs + 3_600_000,
        nowMs
      }).ok
    ).toBe(true);
    expect(
      validateAccessModeTransition({
        callerKind: "admin-remote",
        currentMode: "on-demand",
        currentExpiresAtMs: nowMs + 3_600_000,
        nextMode: "on-demand",
        nextExpiresAtMs: nowMs + 1_800_000,
        nowMs
      }).ok
    ).toBe(true);
    expect(
      validateAccessModeTransition({
        callerKind: "admin-remote",
        currentMode: "on-demand",
        currentExpiresAtMs: nowMs + 3_600_000,
        nextMode: "on-demand",
        nextExpiresAtMs: nowMs + 7_200_000,
        nowMs
      })
    ).toMatchObject({ ok: false, httpStatus: 403 });
    expect(
      validateAccessModeTransition({
        callerKind: "admin-remote",
        currentMode: "disabled",
        nextMode: "managed",
        nowMs
      })
    ).toMatchObject({ ok: false, httpStatus: 403 });
    expect(
      validateAccessModeTransition({
        callerKind: "owner",
        currentMode: "disabled",
        nextMode: "on-demand",
        nextExpiresAtMs: nowMs + MAX_ON_DEMAND_GRANT_TTL_MS + 1,
        nowMs
      })
    ).toMatchObject({ ok: false, httpStatus: 400 });
    expect(
      validateAccessModeTransition({
        callerKind: "owner",
        currentMode: "disabled",
        nextMode: "managed",
        nowMs
      }).ok
    ).toBe(true);
    expect(
      validateAccessModeTransition({
        callerKind: "kksm2-cli",
        currentMode: "disabled",
        nextMode: "managed",
        nowMs
      }).ok
    ).toBe(true);

    const dir = await makeTempDir("nomsod-mini-authz-");
    const reg = await TenantRegistry.open({ dataDir: dir, presenceFlushMs: 0 });
    try {
      const { user, cluster } = await reg.inviteUser({
        email: "dave@example.com",
        displayName: "Dave",
        initialSlug: "main",
        actorId: ADMIN_ACTOR,
        nowMs
      });
      await reg.completeVerifiedGoogleLogin({
        email: "dave@example.com",
        googleSub: "sub-dave",
        emailVerified: true,
        nowMs: nowMs + 100
      });
      await reg.setClusterAccessMode({
        userId: user.userId,
        clusterId: cluster.clusterId,
        callerKind: "admin-remote",
        accessMode: "disabled",
        nowMs: nowMs + 200
      });

      const snap = reg.getSnapshot();
      expect(
        authorizeClusterAccess(
          snap,
          { kind: "admin-remote", expectedOwnerUserId: user.userId },
          cluster.clusterId,
          "containment_write",
          nowMs + 300
        ).allowed
      ).toBe(true);
      expect(
        authorizeClusterAccess(
          snap,
          { kind: "admin-remote", expectedOwnerUserId: user.userId },
          cluster.clusterId,
          "data_read",
          nowMs + 300
        )
      ).toMatchObject({ allowed: false, httpStatus: 403 });
      expect(
        authorizeClusterAccess(
          snap,
          { kind: "user", userId: user.userId },
          cluster.clusterId,
          "add_member",
          nowMs + 300
        )
      ).toMatchObject({ allowed: false, httpStatus: 403, code: "multi_user_sharing_disabled" });
    } finally {
      await reg.close();
    }
  });

  it("clamps toolsets, blocks denied agent/gateway operations, and restricts upstream MCP transport to https:443", () => {
    const widened = intersectMiniToolsets(["all", "support", "ssh-targets"]);
    expect(widened.has("filesystem")).toBe(true);
    expect((widened as Set<string>).has("support")).toBe(false);
    expect((widened as Set<string>).has("ssh-targets")).toBe(false);

    expect(isAllowedMiniAgentMethod("windows.autologon")).toBe(false);
    expect(isAllowedMiniAgentMethod("agent.reload_runtime")).toBe(false);
    expect(isAllowedMiniAgentMethod("agent.rollback_runtime")).toBe(false);
    expect(isAllowedMiniAgentMethod("filesystem.read")).toBe(true);

    expect(isAllowedMiniGatewayTool("reload_runtime")).toBe(false);
    expect(isAllowedMiniGatewayTool("rollback_runtime")).toBe(false);
    expect(isAllowedMiniGatewayTool("runtime_status")).toBe(false);
    expect(isAllowedMiniGatewayTool("list_computers")).toBe(true);

    expect(isAllowedMiniUpstreamTransport("streamable-http", "https://mcp.example.com/v1").allowed).toBe(
      true
    );
    expect(isAllowedMiniUpstreamTransport("stdio", "npx something").allowed).toBe(false);
    expect(isAllowedMiniUpstreamTransport("streamable-http", "http://mcp.example.com").allowed).toBe(
      false
    );
    expect(isAllowedMiniUpstreamTransport("streamable-http", "file:///etc/passwd").allowed).toBe(false);
    expect(isAllowedMiniUpstreamTransport("streamable-http", "https://mcp.example.com:8443").allowed).toBe(
      false
    );
  });
});

describe("TenantHub, TenantManager, StorageQuotaLedger, and runtime-guard", () => {
  it("enforces agent version floor, socket cap, cluster isolation, backpressure, and revocation teardown", async () => {
    const hub = new TenantHub({
      maxSockets: 2,
      maxBufferedBytes: 128,
      minAgentVersion: "0.4.140",
      recommendedAgentVersion: "0.4.147"
    });
    const oldSock = createFakeSocket();
    const rejected = hub.registerDeviceSocket({
      clusterId: "mini_000000000001",
      innerDeviceId: "old",
      socket: oldSock,
      agentVersion: "0.4.100",
      protocolVersion: 1
    });
    expect(rejected).toMatchObject({
      ok: false,
      closeCode: MINI_WS_CLOSE_CODES.AGENT_VERSION_UNSUPPORTED
    });
    expect(oldSock.closedWith[0]?.code).toBe(4009);

    const s1 = createFakeSocket();
    const s2 = createFakeSocket(256);
    const s3 = createFakeSocket();
    const r1 = hub.registerDeviceSocket({
      clusterId: "mini_000000000001",
      innerDeviceId: "pc-1",
      socket: s1,
      agentVersion: "0.4.145",
      protocolVersion: 1
    });
    expect(r1).toMatchObject({ ok: true, outdated: true });
    expect(
      hub.registerDeviceSocket({
        clusterId: "mini_000000000002",
        innerDeviceId: "pc-2",
        socket: s2,
        agentVersion: "0.4.147",
        protocolVersion: 1
      })
    ).toMatchObject({ ok: true, outdated: false });
    expect(
      hub.registerDeviceSocket({
        clusterId: "mini_000000000002",
        innerDeviceId: "pc-3",
        socket: s3,
        agentVersion: "0.4.147",
        protocolVersion: 1
      })
    ).toMatchObject({ ok: false, code: "max_sockets_reached" });

    expect(hub.listClusterDevices("mini_000000000001").map(d => d.innerDeviceId)).toEqual(["pc-1"]);
    expect(() =>
      hub.sendToDevice("mini_000000000001", "pc-1", "windows.autologon", "{}")
    ).toThrow(MiniHubError);
    expect(() => hub.sendToDevice("mini_000000000002", "pc-2", "fs.read", "{}")).toThrow(
      MiniHubError
    );
    expect(s2.closedWith[0]?.code).toBe(1008);

    const sseCtrl = new AbortController();
    const rpcCtrl = new AbortController();
    hub.registerSseStream({
      streamId: "sse-1",
      userId: "usr_000000000001",
      clusterId: "mini_000000000001",
      controller: sseCtrl
    });
    hub.registerPendingRpc({
      rpcId: "rpc-1",
      clusterId: "mini_000000000001",
      innerDeviceId: "pc-1",
      callerUserId: "usr_000000000001",
      controller: rpcCtrl
    });
    hub.abortUserSessions("usr_000000000001");
    expect(sseCtrl.signal.aborted).toBe(true);
    expect(rpcCtrl.signal.aborted).toBe(true);
    expect(hub.listClusterDevices("mini_000000000001")).toHaveLength(1);

    // Wire registry revocation directly to hub.
    const dir = await makeTempDir("nomsod-mini-hubwire-");
    const reg = await TenantRegistry.open({
      dataDir: dir,
      onRevocation: ev => {
        hub.applyRevocationEvent(ev);
      },
      presenceFlushMs: 0
    });
    try {
      const { user, cluster } = await reg.inviteUser({
        email: "wire@example.com",
        displayName: "Wire",
        initialSlug: "w",
        actorId: ADMIN_ACTOR,
        nowMs: 1_000
      });
      await reg.completeVerifiedGoogleLogin({
        email: "wire@example.com",
        googleSub: "sub-wire",
        emailVerified: true,
        nowMs: 1_100
      });
      const devSock = createFakeSocket();
      hub.registerDeviceSocket({
        clusterId: cluster.clusterId,
        innerDeviceId: "node-1",
        socket: devSock,
        agentVersion: "0.4.147",
        protocolVersion: 1
      });
      await reg.setClusterStatus({
        userId: user.userId,
        clusterId: cluster.clusterId,
        status: "suspended",
        actorId: ADMIN_ACTOR,
        nowMs: 1_200
      });
      expect(devSock.closedWith[0]?.code).toBe(MINI_WS_CLOSE_CODES.CLUSTER_SUSPENDED);
    } finally {
      await reg.close();
    }
  });

  it("coalesces concurrent cold loads, protects pinned tenants from eviction, and enforces export slots", async () => {
    const dir = await makeTempDir("nomsod-mini-mgr-");
    let nowMs = 10_000;
    let opens = 0;
    const closed: string[] = [];
    const manager = new TenantManager<{ id: string }>({
      tenantsRoot: dir,
      maxHotTenants: 2,
      idleEvictMs: 5_000,
      maxConcurrentExports: 2,
      maxExportsPerCluster: 1,
      now: () => nowMs,
      openBundle: async clusterId => {
        opens += 1;
        await new Promise(resolve => setTimeout(resolve, 15));
        return { id: clusterId };
      },
      closeBundle: clusterId => {
        closed.push(clusterId);
      }
    });
    try {
      const [l1a, l1b] = await Promise.all([
        manager.acquire("mini_000000000001"),
        manager.acquire("mini_000000000001")
      ]);
      expect(opens).toBe(1);
      expect(manager.getEntryState("mini_000000000001")?.pinCount).toBe(2);

      const l2 = await manager.acquire("mini_000000000002");
      l2.release();
      const l3 = await manager.acquire("mini_000000000003");
      // c1 is pinned so unpinned LRU c2 is evicted instead.
      expect(manager.getEntryState("mini_000000000001")).not.toBeNull();
      expect(manager.getEntryState("mini_000000000002")).toBeNull();
      expect(closed).toContain("mini_000000000002");

      l1a.release();
      l1b.release();
      nowMs += 6_000;
      const idleEvicted = await manager.evictIdle(nowMs);
      expect(idleEvicted).toEqual(["mini_000000000001"]);
      l3.release();

      const exp1 = await manager.acquireExportSlot("mini_000000000001");
      await expect(manager.acquireExportSlot("mini_000000000001")).rejects.toBeInstanceOf(
        MiniTenantManagerError
      );
      const exp2 = await manager.acquireExportSlot("mini_000000000002");
      await expect(manager.acquireExportSlot("mini_000000000003")).rejects.toMatchObject({
        code: "global_export_capacity_reached",
        httpStatus: 503
      });
      exp1.release();
      exp2.release();
    } finally {
      await manager.closeAll();
    }
  });

  it("enforces path containment, block rounding, reservation/stream quota limits, and orphan tmp cleanup", async () => {
    const dir = await makeTempDir("nomsod-mini-quota-");
    const cid = "mini_00000000000a";
    expect(() => resolveContainedTenantPath(dir, "bad_id")).toThrow(MiniStorageError);
    expect(() => resolveContainedTenantPath(dir, cid, "../escape")).toThrow(MiniStorageError);
    expect(() => resolveContainedTenantPath(dir, cid, path.resolve(dir, "abs"))).toThrow(
      MiniStorageError
    );
    expect(() => resolveContainedTenantPath(dir, cid, "bad\0name")).toThrow(MiniStorageError);
    expect(roundUpToStorageBlock(0)).toBe(0);
    expect(roundUpToStorageBlock(1)).toBe(4_096);
    expect(roundUpToStorageBlock(4_097)).toBe(8_192);

    const clusterDir = path.join(dir, cid);
    await fs.mkdir(clusterDir, { recursive: true });
    await fs.writeFile(path.join(clusterDir, "note.txt"), "hello", "utf8");
    await fs.writeFile(path.join(clusterDir, "stale.tmp"), "orphan", "utf8");

    const ledger = new StorageQuotaLedger(dir);
    const hydrated = await ledger.hydrateCluster(cid, { cleanupOrphanTmp: true });
    expect(hydrated.fileCount).toBe(1);
    expect(hydrated.usedBytes).toBe(4_096);
    await expect(fs.access(path.join(clusterDir, "stale.tmp"))).rejects.toThrow();

    const limits = { maxStorageBytes: 8_192, maxFiles: 2 };
    const lease = ledger.reserve(cid, 100, 1, limits);
    expect(() => ledger.reserve(cid, 100, 1, limits)).toThrow(MiniStorageError);
    lease.release();

    const streamGuard = ledger.createByteLimitTransform(cid, limits, 1);
    const sink = new Writable({
      write(_chunk, _enc, cb) {
        cb();
      }
    });
    await expect(
      pipeline(Readable.from([Buffer.alloc(3_000), Buffer.alloc(3_000)]), streamGuard.transform, sink)
    ).rejects.toMatchObject({ code: "storage_quota_exceeded", httpStatus: 413 });
    expect(ledger.getUsage(cid)?.reservedBytes).toBe(0);

    // Verify symlink rejection when platform permissions allow creating symlinks.
    const outsideFile = path.join(dir, "outside.txt");
    await fs.writeFile(outsideFile, "secret", "utf8");
    const linkPath = path.join(clusterDir, "link.txt");
    let symlinkCreated = false;
    try {
      await fs.symlink(outsideFile, linkPath);
      symlinkCreated = true;
    } catch {
      // Skip symlink assertion on Windows environments lacking symlink privilege.
    }
    if (symlinkCreated) {
      await expect(ledger.hydrateCluster(cid)).rejects.toMatchObject({
        code: "symlink_forbidden",
        httpStatus: 403
      });
    }
  });

  it("blocks forbidden Workers env vars without leaking secret values", () => {
    expect(() => assertNoWorkersEnvVars({ NODE_ENV: "production" })).not.toThrow();
    const secret = "super-secret-workers-token-999";
    let caught: unknown;
    try {
      assertNoWorkersEnvVars({ NOMSOD_WORKERS_TOKEN: secret, WORKERS_DASHBOARD_URL: "https://x" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(MiniRuntimeGuardError);
    expect((caught as Error).message).toContain("NOMSOD_WORKERS_TOKEN");
    expect((caught as Error).message).not.toContain(secret);
    expect(isMiniSpawnBlocked()).toBe(false);
    expect(() => assertMiniSpawnAllowed("test")).not.toThrow();
  });
});

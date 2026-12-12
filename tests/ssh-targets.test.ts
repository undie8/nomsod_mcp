import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildSshKeySetupCommands,
  computeClusterKeysHash,
  isValidSshTargetId,
  normalizeSshTargetId,
  validateSshHost,
  validateSshPort,
  validateSshUsername
} from "../src/shared/ssh-target-types.js";
import { ClusterSshTargetStore } from "../src/supervisor/ssh-target-store.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nomsod-ssh-targets-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("ssh-target-types", () => {
  it("normalizes and validates target ids, hosts, users, and ports", () => {
    expect(normalizeSshTargetId("ssh_Office-PC 01")).toBe("office-pc-01");
    expect(isValidSshTargetId("office-pc-01")).toBe(true);
    expect(isValidSshTargetId("")).toBe(false);

    expect(validateSshHost("192.168.1.96")).toBe("192.168.1.96");
    expect(validateSshHost("nas.local")).toBe("nas.local");
    expect(() => validateSshHost("-oProxyCommand=bad")).toThrow();
    expect(() => validateSshHost("bad host")).toThrow();

    expect(validateSshUsername("office")).toBe("office");
    expect(() => validateSshUsername("-bad")).toThrow();
    expect(() => validateSshUsername("bad user")).toThrow();

    expect(validateSshPort(undefined)).toBe(22);
    expect(validateSshPort(2222)).toBe(2222);
    expect(() => validateSshPort(0)).toThrow();
    expect(() => validateSshPort(70000)).toThrow();
  });

  it("builds POSIX and Windows one-liner key setup commands", () => {
    const key1 = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyData12345678901234567890123456789012 nomsod@undie";
    const key2 = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyData99999999999999999999999999999999 nomsod@mac";
    const cmds = buildSshKeySetupCommands([key1, key2, key1]);
    expect(cmds.publicKeys).toHaveLength(2);
    expect(cmds.posix).toContain("authorized_keys");
    expect(cmds.posix).toContain("nomsod@undie");
    expect(cmds.windowsAdmin).toContain("OpenSSH.Server");
    expect(cmds.windowsAdmin).toContain("PowerShell/Win32-OpenSSH");
    expect(cmds.windowsAdmin).toContain("-Profile Any");
    expect(cmds.windowsAdmin).toContain("administrators_authorized_keys");
    expect(cmds.windowsUser).toContain("authorized_keys");
  });

  it("computes deterministic order-independent cluster keys hash", () => {
    const k1 = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMock1 nomsod@undie";
    const k2 = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMock2 nomsod@mac";
    const r1 = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockOld nomsod@old";
    expect(computeClusterKeysHash([k1, k2], [r1])).toBe(computeClusterKeysHash([k2, k1, k1], [r1]));
    expect(computeClusterKeysHash([k1, k2], [])).not.toBe(computeClusterKeysHash([k1, k2], [r1]));
  });
});

describe("ClusterSshTargetStore", () => {
  it("persists save, probe result, and tombstone delete", async () => {
    const rootDir = makeTempDir();
    const store = new ClusterSshTargetStore({
      rootDir,
      nodeName: "Undie",
      clusterId: "test-cluster",
      clusterKey: "test-key",
      resolvePeers: async () => []
    });
    await store.initialize();

    const saved = await store.saveTarget({
      id: "office-ssh",
      label: "งานธุรการ (SSH)",
      host: "192.168.1.96",
      port: 22,
      username: "office",
      platform: "windows",
      viaNode: "Undie"
    });
    expect(saved.deviceId).toBe("ssh_office-ssh");
    expect(saved.online).toBe(false);

    const probed = await store.recordProbeResult("ssh_office-ssh", {
      ok: true,
      id: "office-ssh",
      deviceId: "ssh_office-ssh",
      viaNode: "Undie",
      latencyMs: 42,
      platform: "windows",
      remoteHostname: "DESKTOP-5VU4SLK",
      remoteOs: "Windows 11"
    });
    expect(probed?.online).toBe(true);
    expect(probed?.remoteHostname).toBe("DESKTOP-5VU4SLK");

    const synced = await store.recordKeySyncResult("ssh_office-ssh", {
      ok: true,
      keysHash: "abcdef0123456789",
      keyCount: 3
    });
    expect(synced?.syncedKeysHash).toBe("abcdef0123456789");
    expect(synced?.syncedKeyCount).toBe(3);

    // Reload from disk
    const store2 = new ClusterSshTargetStore({
      rootDir,
      nodeName: "Undie",
      clusterId: "test-cluster",
      clusterKey: "test-key",
      resolvePeers: async () => []
    });
    await store2.initialize();
    expect(store2.listTargets()).toHaveLength(1);
    expect(store2.getTarget("ssh_office-ssh")?.online).toBe(true);
    expect(store2.getTarget("ssh_office-ssh")?.syncedKeysHash).toBe("abcdef0123456789");
    expect(store2.getTarget("ssh_office-ssh")?.syncedKeyCount).toBe(3);

    const del = await store2.deleteTarget("ssh_office-ssh");
    expect(del.deleted).toBe(true);
    expect(store2.listTargets()).toHaveLength(0);
    expect(store2.listTargets(true)).toHaveLength(1);
  });
});

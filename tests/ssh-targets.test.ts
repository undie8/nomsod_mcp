import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildSshKeySetupCommands,
  computeClusterKeysHash,
  isValidSshTargetId,
  normalizeSshTargetId,
  validateSshHost,
  validateSshPort,
  validateSshUsername
} from "../src/shared/ssh-target-types.js";
import {
  buildPosixStatCommand,
  executeSshTargetRpc,
  parsePosixStatOutput,
  type SshTargetConnectionSpec
} from "../src/agent/ssh-target-runner.js";
import { ClusterSshTargetStore } from "../src/supervisor/ssh-target-store.js";
import { createSshTargetDispatcher } from "../src/supervisor/ssh-target-dispatcher.js";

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

describe("ssh-target-runner fs.stat / fs.info parity", () => {
  const dummySpec: SshTargetConnectionSpec = {
    id: "nas",
    deviceId: "ssh_nas",
    host: "10.0.0.2",
    port: 22,
    username: "ops",
    platform: "linux"
  };

  it("routes both canonical fs.stat and legacy fs.info (unlike unsupported methods)", async () => {
    await expect(executeSshTargetRpc(dummySpec, "fs.stat", { path: "" })).rejects.toThrow("path is required.");
    await expect(executeSshTargetRpc(dummySpec, "fs.info", { path: "" })).rejects.toThrow("path is required.");
    await expect(executeSshTargetRpc(dummySpec, "fs.nonexistent", {})).rejects.toThrow(
      /not supported on agentless SSH target/
    );
  });

  it("builds safe POSIX stat command handling broken symlinks and single quotes", () => {
    const cmd = buildPosixStatCommand("/tmp/my file's.env");
    expect(cmd).toContain("p='/tmp/my file'\\''s.env';");
    expect(cmd).toContain('[ -L "$p" ] || [ -e "$p" ]');
    expect(cmd).toContain("stat -c '%s %a %Y'");
    expect(cmd).toContain("stat -f '%z %Lp %m'");
  });

  it("parses POSIX stat outputs matching agent fs.stat shape", () => {
    expect(parsePosixStatOutput("/vol/.env", "MISSING\n")).toEqual({
      path: "/vol/.env",
      exists: false
    });

    expect(parsePosixStatOutput("/vol/docker-compose.yml", "EXISTS file 0 3019 644 1797160484\n")).toEqual({
      path: "/vol/docker-compose.yml",
      exists: true,
      type: "file",
      isSymlink: false,
      size: 3019,
      mode: "644",
      mtime: new Date(1797160484 * 1000).toISOString()
    });

    expect(parsePosixStatOutput("/vol/tmp", "banner line\nEXISTS directory 0 0 1777 1797160322\n")).toEqual({
      path: "/vol/tmp",
      exists: true,
      type: "directory",
      isSymlink: false,
      size: 0,
      mode: "777",
      mtime: new Date(1797160322 * 1000).toISOString()
    });

    expect(parsePosixStatOutput("/vol/broken-link", "EXISTS symlink 1 12 777 1797160322\n")).toEqual({
      path: "/vol/broken-link",
      exists: true,
      type: "symlink",
      isSymlink: true,
      size: 12,
      mode: "777",
      mtime: new Date(1797160322 * 1000).toISOString()
    });

    expect(parsePosixStatOutput("/vol/fifo", "EXISTS other 0 \n")).toEqual({
      path: "/vol/fifo",
      exists: true,
      type: "other",
      isSymlink: false
    });

    expect(() => parsePosixStatOutput("/vol/x", "garbled")).toThrow(/Unexpected fs\.stat output/);
  });

  it("keeps cached SSH target online on non-connectivity RPC errors and marks offline on timeouts", async () => {
    const targetRec = {
      id: "nas1",
      deviceId: "ssh_nas1",
      label: "NAS1",
      host: "192.168.1.50",
      port: 22,
      username: "admin",
      platform: "linux" as const,
      viaNode: "Undie"
    };
    const markActivity = vi.fn(async () => {});
    const hubRequest = vi.fn();
    const dispatcher = createSshTargetDispatcher({
      nodeName: "Undie",
      hub: {
        listDevices: () => [
          { deviceId: "dev_1", displayName: "Undie", hostname: "Undie", online: true, isSupportGuest: false }
        ],
        request: hubRequest
      } as any,
      sshMeshStore: { listNodes: () => [] } as any,
      sshTargetStore: {
        getTarget: (id: string) => (id === "ssh_nas1" || id === "nas1" ? targetRec : undefined),
        listTargets: () => [targetRec],
        markActivity,
        recordProbeResult: vi.fn(async () => {}),
        recordKeySyncResult: vi.fn(async () => {})
      } as any
    });

    hubRequest.mockRejectedValueOnce(new Error('Method "fs.stat" is not supported on agentless SSH target "ssh_nas1"'));
    await expect(dispatcher.dispatchSshTargetRequest("ssh_nas1", "fs.stat", { path: "/tmp" })).rejects.toThrow(/not supported/);
    expect(markActivity).not.toHaveBeenCalled();

    hubRequest.mockRejectedValueOnce(new Error("ssh: connect to host 192.168.1.50 port 22: Connection timed out"));
    await expect(dispatcher.dispatchSshTargetRequest("ssh_nas1", "fs.stat", { path: "/tmp" })).rejects.toThrow(/Connection timed out/);
    expect(markActivity).toHaveBeenCalledTimes(1);
    expect(markActivity).toHaveBeenCalledWith("nas1", false, expect.stringContaining("Connection timed out"));
    dispatcher.clearTimers();
  });
});

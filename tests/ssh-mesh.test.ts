import { execFile } from "node:child_process";
import http from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { URL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  applySshMeshPeers,
  ensureTopIncludeInSshConfig,
  inspectWindowsSshdConfigText,
  MESH_BEGIN_MARKER,
  MESH_CONF_NAME,
  MESH_END_MARKER,
  MESH_KNOWN_HOSTS_NAME,
  mergeAuthorizedKeysContent,
  renderSshMeshConfig,
  renderSshMeshKnownHosts
} from "../src/agent/ssh-mesh.js";
import {
  normalizeOpenSshPublicKey,
  normalizeSshMeshRecord,
  resolveUniquePeerAliases,
  sanitizeSshAlias,
  type SshMeshNodeRecord
} from "../src/shared/ssh-mesh-types.js";
import { ClusterSshMeshStore } from "../src/supervisor/ssh-mesh-store.js";

const runExec = promisify(execFile);
const VALID_ED25519_A = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyAlpha11111111111111111111111111111111";
const VALID_ED25519_B = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyBravo22222222222222222222222222222222";
const VALID_HOST_A = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHostKeyAlpha11111111111111111111111111111111";

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRecord(overrides: Partial<SshMeshNodeRecord> = {}): SshMeshNodeRecord {
  return {
    deviceId: "device_mac_01",
    displayName: "mac",
    alias: "nomsod-mac",
    hostname: "mac",
    platform: "darwin",
    sshUser: "gunn",
    sshPort: 22,
    tailscaleIp: "100.97.208.25",
    lanIps: ["192.168.1.25"],
    clientPublicKey: `${VALID_ED25519_A} nomsod-mesh:device_mac_01`,
    hostPublicKeys: [VALID_HOST_A],
    sshdListening: true,
    updatedAtMs: Date.now(),
    ...overrides
  };
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("ssh-mesh-types validation & sanitization", () => {
  it("sanitizes arbitrary display names into safe nomsod-* aliases", () => {
    expect(sanitizeSshAlias("MacBook Air (Gunn)")).toBe("nomsod-macbook-air-gunn");
    expect(sanitizeSshAlias("เครื่องครู", "device_abc123")).toBe("nomsod-deviceabc123");
  });

  it("rejects authorized_keys option injection, newlines, and invalid key types", () => {
    expect(normalizeOpenSshPublicKey(`command="calc.exe" ${VALID_ED25519_A}`)).toBeNull();
    expect(normalizeOpenSshPublicKey(`${VALID_ED25519_A}\n${VALID_ED25519_B}`)).toBeNull();
    expect(normalizeOpenSshPublicKey("ssh-dss AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyAlpha11111111111111111111111111111111")).toBeNull();
    expect(normalizeOpenSshPublicKey(`${VALID_ED25519_A} valid-comment`)).toBe(`${VALID_ED25519_A} valid-comment`);
    expect(normalizeOpenSshPublicKey(`${VALID_ED25519_A} valid-comment\n`)).toBe(`${VALID_ED25519_A} valid-comment`);
    expect(normalizeOpenSshPublicKey(`${VALID_ED25519_A} valid-comment\r\n`)).toBe(`${VALID_ED25519_A} valid-comment`);
  });

  it("rejects malformed usernames, ports, and empty keys on non-revoked records", () => {
    expect(normalizeSshMeshRecord(makeRecord({ sshUser: "bad user" }))).toBeNull();
    expect(normalizeSshMeshRecord(makeRecord({ sshPort: 70000 }))).toBeNull();
    expect(normalizeSshMeshRecord(makeRecord({ clientPublicKey: "" }))).toBeNull();
    const revoked = normalizeSshMeshRecord(makeRecord({ revoked: true, clientPublicKey: "" }));
    expect(revoked?.revoked).toBe(true);
  });

  it("deduplicates colliding peer aliases deterministically", () => {
    const a = makeRecord({ deviceId: "device_aaa111", displayName: "Office", alias: "nomsod-office" });
    const b = makeRecord({ deviceId: "device_bbb222", displayName: "Office", alias: "nomsod-office" });
    const map = resolveUniquePeerAliases([b, a]);
    expect(map.get("device_aaa111")).toBe("nomsod-office");
    expect(map.get("device_bbb222")).toBe("nomsod-office-bbb222");
  });
});

describe("agent ssh-mesh file rendering & idempotent apply", () => {
  it("preserves user authorized_keys and replaces only the managed block", () => {
    const userKey = `${VALID_ED25519_B} owner-manual`;
    const merged = mergeAuthorizedKeysContent(userKey + "\n", [makeRecord()]);
    expect(merged).toContain(userKey);
    expect(merged).toContain(MESH_BEGIN_MARKER);
    expect(merged).toContain(VALID_ED25519_A);
    expect(merged).toContain(MESH_END_MARKER);

    // Revoking peer removes managed block cleanly while keeping owner key.
    const afterRevoke = mergeAuthorizedKeysContent(merged, [makeRecord({ revoked: true })]);
    expect(afterRevoke.trim()).toBe(userKey);
  });

  it("places Include nomsod_mesh.conf at the very top of ~/.ssh/config before Host blocks", () => {
    const existing = "Host mac\n    HostName 100.97.208.25\n    User gunn\n";
    const updated = ensureTopIncludeInSshConfig(existing, true);
    expect(updated.indexOf(`Include ${MESH_CONF_NAME}`)).toBeLessThan(updated.indexOf("Host mac"));
    expect(ensureTopIncludeInSshConfig(updated, true)).toBe(updated);
    expect(ensureTopIncludeInSshConfig(updated, false)).toBe(existing);
  });

  it("prefers Tailscale IP over LAN IP and formats non-22 known_hosts ports", () => {
    const peerTs = makeRecord({ tailscaleIp: "100.97.208.25", lanIps: ["192.168.1.25"], sshPort: 22 });
    const peerLan = makeRecord({
      deviceId: "device_lan_02",
      displayName: "lab",
      alias: "nomsod-lab",
      hostname: "lab-pc",
      tailscaleIp: undefined,
      lanIps: ["192.168.1.77"],
      sshPort: 2222,
      clientPublicKey: VALID_ED25519_B
    });

    const conf = renderSshMeshConfig([peerTs, peerLan]);
    expect(conf).toContain("Host nomsod-mac\n    HostName 100.97.208.25\n    User gunn\n    Port 22");
    expect(conf).toContain("Host nomsod-lab\n    HostName 192.168.1.77\n    User gunn\n    Port 2222");

    const kh = renderSshMeshKnownHosts([peerTs, peerLan]);
    expect(kh).toContain(`100.97.208.25 ${VALID_HOST_A}`);
    expect(kh).toContain(`[192.168.1.77]:2222 ${VALID_HOST_A}`);
  });

  it("applies peer files cleanly, skips self, and is idempotent on second run", async () => {
    const sshDir = makeTempDir("nomsod-ssh-dir-");
    writeFileSync(path.join(sshDir, "config"), "Host custom\n    HostName 10.0.0.5\n", "utf8");
    const selfNode = makeRecord({ deviceId: "device_self", alias: "nomsod-undie", clientPublicKey: VALID_ED25519_B });
    const peerNode = makeRecord({ deviceId: "device_mac_01", alias: "nomsod-mac", clientPublicKey: VALID_ED25519_A });

    const first = await applySshMeshPeers("device_self", [selfNode, peerNode], sshDir);
    expect(first.peerCount).toBe(1);
    expect(first.aliases).toEqual(["nomsod-mac"]);
    expect(first.changedFiles).toEqual(["authorized_keys", MESH_KNOWN_HOSTS_NAME, MESH_CONF_NAME, "config"]);

    const authKeys = readFileSync(path.join(sshDir, "authorized_keys"), "utf8");
    expect(authKeys).toContain(VALID_ED25519_A);
    expect(authKeys).not.toContain(VALID_ED25519_B);

    const second = await applySshMeshPeers("device_self", [selfNode, peerNode], sshDir);
    expect(second.changedFiles).toEqual([]);
  });

  it("classifies Windows sshd_config Match Group administrators accurately", () => {
    const restricted = `
PubkeyAuthentication yes
Match Group administrators
       AuthorizedKeysFile __PROGRAMDATA__/ssh/administrators_authorized_keys
`;
    const optionA = `
PubkeyAuthentication yes
Match Group administrators
       AuthorizedKeysFile .ssh/authorized_keys __PROGRAMDATA__/ssh/administrators_authorized_keys
`;
    expect(inspectWindowsSshdConfigText(restricted, true)).toBe("admin-file-only");
    expect(inspectWindowsSshdConfigText(optionA, true)).toBe("user-authorized-keys");
    expect(inspectWindowsSshdConfigText(restricted, false)).toBe("non-admin");
  });
});

describe("ClusterSshMeshStore persistence, revocation, and signed peer sync", () => {
  it("syncs nodes and revocations over authenticated peer HTTP and rejects unauthenticated requests", async () => {
    const dirA = makeTempDir("nomsod-mesh-a-");
    const dirB = makeTempDir("nomsod-mesh-b-");
    const clusterKey = "test-cluster-secret-key-0123456789abcdef";

    let peerUrlA = "";
    const storeA = new ClusterSshMeshStore({
      rootDir: dirA,
      nodeName: "UNDIE",
      clusterId: "nomsod-test",
      clusterKey,
      resolvePeers: async () => []
    });
    const storeB = new ClusterSshMeshStore({
      rootDir: dirB,
      nodeName: "mac",
      clusterId: "nomsod-test",
      clusterKey,
      resolvePeers: async () => (peerUrlA ? [peerUrlA] : [])
    });
    await storeA.initialize();
    await storeB.initialize();

    const serverA = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      if (await storeA.servePeerHttp(req, res, url)) return;
      res.writeHead(404);
      res.end();
    });
    servers.push(serverA);
    await new Promise<void>(resolve => serverA.listen(0, "127.0.0.1", resolve));
    const addr = serverA.address();
    if (!addr || typeof addr === "string") throw new Error("expected tcp address");
    peerUrlA = `http://127.0.0.1:${addr.port}`;

    // Unauthenticated access must fail closed with 401.
    const unauthStatus = await new Promise<number>((resolve, reject) => {
      http.get(`${peerUrlA}/internal/ssh-mesh/state`, res => {
        res.resume();
        resolve(res.statusCode || 0);
      }).on("error", reject);
    });
    expect(unauthStatus).toBe(401);

    // Publish on A -> sync to B.
    const published = await storeA.upsertNode(makeRecord({ deviceId: "device_math", alias: "nomsod-math" }));
    expect(published.changed).toBe(true);
    // Identical publish is a no-op.
    const duplicate = await storeA.upsertNode(makeRecord({ deviceId: "device_math", alias: "nomsod-math" }));
    expect(duplicate.changed).toBe(false);

    const sync1 = await storeB.syncWithPeers();
    expect(sync1.peersReached).toBe(1);
    expect(sync1.applied).toBe(1);
    expect(storeB.listNodes(false).map(n => n.alias)).toEqual(["nomsod-math"]);

    // Revoke on A -> propagates to B.
    await storeA.revokeNode("device_math");
    const sync2 = await storeB.syncWithPeers();
    expect(sync2.applied).toBe(1);
    expect(storeB.listNodes(false)).toEqual([]);
    expect(storeB.listNodes(true)[0]?.revoked).toBe(true);

    // Reload B from disk preserves revoked tombstone.
    const storeBReloaded = new ClusterSshMeshStore({
      rootDir: dirB,
      nodeName: "mac",
      clusterId: "nomsod-test",
      clusterKey,
      resolvePeers: async () => []
    });
    await storeBReloaded.initialize();
    expect(storeBReloaded.listNodes(true)[0]?.revoked).toBe(true);
  });
});

describe.skipIf(process.platform !== "win32")("ensure-ssh-mesh.ps1 Option A sshd_config updater", () => {
  it("prepends .ssh/authorized_keys while preserving administrators_authorized_keys", async () => {
    const scriptPath = path.resolve("scripts/windows/ensure-ssh-mesh.ps1");
    const src = readFileSync(scriptPath, "utf8");
    const fnMatch = src.match(/function Update-SshdConfigForUserAuthorizedKeys \{[\s\S]*?\r?\n\}/);
    expect(fnMatch).not.toBeNull();
    const ps = `
${fnMatch![0]}
$cfg = "Match Group administrators\`r\`n       AuthorizedKeysFile __PROGRAMDATA__/ssh/administrators_authorized_keys\`r\`n"
$r1 = Update-SshdConfigForUserAuthorizedKeys -Content $cfg
$r2 = Update-SshdConfigForUserAuthorizedKeys -Content $r1.Content
"$($r1.Changed)|$($r2.Changed)|$($r1.Content.Trim())"
`;
    const { stdout } = await runExec("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", ps], {
      encoding: "utf8",
      windowsHide: true
    });
    const [c1, c2, body] = stdout.trim().split("|");
    expect(c1).toBe("True");
    expect(c2).toBe("False");
    expect(body).toContain("AuthorizedKeysFile .ssh/authorized_keys __PROGRAMDATA__/ssh/administrators_authorized_keys");
  });
});

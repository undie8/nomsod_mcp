import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { executeBinaryFsAction, isBinaryFsAction } from "../src/agent/actions-binary.js";
import {
  createPeerRequestAuth,
  normalizeSocketHostPort,
  signPeerHealthProof,
  verifyPeerResponseSig
} from "../src/supervisor/cluster-sync-utils.js";
import { createPeerHttpServer, type PeerHttpServerDeps } from "../src/supervisor/peer-http-server.js";

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function makePeerServerDeps(overrides: Partial<PeerHttpServerDeps> = {}): PeerHttpServerDeps {
  const noopServe = vi.fn(async () => false);
  return {
    root: os.tmpdir(),
    version: "0.4.117",
    clusterId: "cluster-test-9",
    clusterKey: "ck_phase9_test_secret_key_1234567890",
    nodeName: "TestNode",
    getLocalTunnelReady: () => true,
    getLocalDeviceId: () => "dev-local-1",
    deviceIds: () => ["dev-local-1", "dev-peer-2"],
    syncSupportSessionsWithPeers: vi.fn(async () => ({})),
    hub: {
      id: "hub-test-1",
      listDevices: () => [
        { deviceId: "dev-local-1", isSupportGuest: false } as any,
        { deviceId: "support_guest_1", isSupportGuest: true } as any
      ],
      hasDevice: (id: string) => id === "support_guest_1",
      isSupportGuestDevice: (id: string) => id === "support_guest_1",
      request: vi.fn(async () => ({ ok: true })),
      endSupportDevice: vi.fn(async () => true),
      updateSupportDeviceLabel: vi.fn(),
      handleUpgrade: vi.fn()
    },
    registry: {
      listRecords: () => [
        {
          deviceId: "dev-local-1",
          firstPairedAt: "2026-01-01T00:00:00.000Z",
          lastSeenAt: "2026-12-12T00:00:00.000Z",
          nodeRole: "hub",
          lastDescriptor: { displayName: "TestNode", hostname: "test-node", platform: "win32", arch: "x64" }
        } as any
      ]
    },
    tempMedia: { serveHttp: noopServe },
    profileStore: {
      servePeerHttp: noopServe,
      status: () => ({ hasPolicy: true, totalSkills: 3, lastSyncAt: "2026-12-12T00:00:00.000Z", lastSyncError: null } as any)
    },
    sessionStore: {
      servePeerHttp: noopServe,
      status: () => ({ totalSessions: 2, activeSessions: 1, lastSyncAt: "2026-12-12T00:00:00.000Z", lastSyncError: null } as any)
    },
    memoryStore: {
      servePeerHttp: noopServe,
      status: () => ({ totalMemories: 5, lastSyncAt: "2026-12-12T00:00:00.000Z", lastSyncError: null } as any)
    },
    sshMeshStore: {
      servePeerHttp: noopServe,
      status: () => ({ totalKeys: 4, activeKeys: 3, lastSyncAt: "2026-12-12T00:00:00.000Z", lastSyncError: null } as any)
    },
    sshTargetStore: {
      servePeerHttp: noopServe,
      status: () => ({ totalTargets: 2, onlineTargets: 1, lastSyncAt: "2026-12-12T00:00:00.000Z", lastSyncError: null } as any)
    },
    upstreamMcpStore: {
      servePeerHttp: noopServe,
      status: () => ({ totalMcps: 1, enabledMcps: 1, lastSyncAt: "2026-12-12T00:00:00.000Z", lastSyncError: null } as any)
    },
    relayStore: {
      servePeerHttp: noopServe,
      status: () => ({ totalRelays: 1, enabledRelays: 1, lastSyncAt: "2026-12-12T00:00:00.000Z", lastSyncError: null } as any)
    },
    clusterSecretsStore: {
      servePeerHttp: noopServe,
      status: () => ({ totalSecrets: 2, lastSyncAt: "2026-12-12T00:00:00.000Z", lastSyncError: null } as any)
    },
    enrollment: { servePeerHttp: noopServe },
    supportSessions: {
      exportRecords: () => [{ sessionId: "sup_abc", status: "active" } as any],
      mergePeerRecords: vi.fn(async () => ({ applied: 0, changed: false, newlyRevokedDeviceIds: [] })) as any,
      listSessions: () => [],
      findByRedeemToken: () => undefined,
      redeemSession: vi.fn(async () => ({ ok: false, error: "not_found" })) as any,
      revokeSession: vi.fn(async () => null) as any
    },
    ...overrides
  };
}

describe("Phase 9 decomposition: actions-binary", () => {
  it("classifies binary FS methods accurately via isBinaryFsAction", () => {
    expect(isBinaryFsAction("fs.read_chunk")).toBe(true);
    expect(isBinaryFsAction("fs.write_chunk")).toBe(true);
    expect(isBinaryFsAction("fs.write_binary")).toBe(true);
    expect(isBinaryFsAction("fs.read")).toBe(false);
    expect(isBinaryFsAction("system.info")).toBe(false);
  });

  it("performs multi-chunk fs.read_chunk -> fs.write_chunk round-trip with SHA-256 verification", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "nomsod-bin-"));
    try {
      const srcPath = path.join(tmpDir, "source.bin");
      const dstPath = path.join(tmpDir, "dest.bin");
      const payload = Buffer.from("0123456789abcdef".repeat(32), "utf8");
      const expectedSha = sha256Hex(payload);
      writeFileSync(srcPath, payload);

      const chunk1 = (await executeBinaryFsAction("fs.read_chunk", {
        path: srcPath,
        offset: 0,
        length: 200
      })) as any;
      expect(chunk1.bytesRead).toBe(200);
      expect(chunk1.eof).toBe(false);

      const chunk2 = (await executeBinaryFsAction("fs.read_chunk", {
        path: srcPath,
        offset: 200,
        length: 500
      })) as any;
      expect(chunk2.bytesRead).toBe(payload.length - 200);
      expect(chunk2.eof).toBe(true);

      const w1 = (await executeBinaryFsAction("fs.write_chunk", {
        path: dstPath,
        tempId: "xferphase901",
        offset: 0,
        totalBytes: payload.length,
        dataBase64: chunk1.dataBase64,
        finalize: false
      })) as any;
      expect(w1.ok).toBe(true);
      expect(w1.finalized).toBe(false);

      const w2 = (await executeBinaryFsAction("fs.write_chunk", {
        path: dstPath,
        tempId: "xferphase901",
        offset: 200,
        totalBytes: payload.length,
        dataBase64: chunk2.dataBase64,
        finalize: true,
        expectedFileSha256: expectedSha
      })) as any;
      expect(w2.ok).toBe(true);
      expect(w2.finalized).toBe(true);
      expect(w2.sha256).toBe(expectedSha);
      expect(readFileSync(dstPath).equals(payload)).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("writes binary files atomically via fs.write_binary and validates mutually exclusive sources", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "nomsod-wbin-"));
    try {
      const target = path.join(tmpDir, "hello.bin");
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const sha = sha256Hex(bytes);

      const res = (await executeBinaryFsAction("fs.write_binary", {
        path: target,
        contentBase64: bytes.toString("base64"),
        expectedSha256: sha
      })) as any;
      expect(res.ok).toBe(true);
      expect(res.sha256).toBe(sha);
      expect(res.bytesWritten).toBe(bytes.length);
      expect(readFileSync(target).equals(bytes)).toBe(true);

      await expect(
        executeBinaryFsAction("fs.write_binary", { path: target })
      ).rejects.toThrow(/contentBase64|sourceUrl/i);

      await expect(
        executeBinaryFsAction("fs.write_binary", {
          path: target,
          contentBase64: bytes.toString("base64"),
          sourceUrl: "https://example.com/file.bin"
        })
      ).rejects.toThrow(/mutually exclusive|both/i);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Phase 9 decomposition: peer-http-server", () => {
  it("serves /health with signed x-nomsod-peer-proof and protects /internal/sync/digest with HMAC auth", async () => {
    const deps = makePeerServerDeps();
    const server = createPeerHttpServer(deps);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. /health with valid nonce returns verifiable proof header
      const nonce = "a1b2c3d4e5f60718293a4b5c";
      const healthRes = await fetch(`${baseUrl}/health?nonce=${nonce}`);
      expect(healthRes.status).toBe(200);
      const healthBodyText = await healthRes.text();
      const healthJson = JSON.parse(healthBodyText);
      expect(healthJson.ok).toBe(true);
      expect(healthJson.gatewayNode).toBe("TestNode");
      expect(healthJson.connectedDevices).toBe(1); // excludes support guest
      expect(healthJson.tunnelReady).toBe(true);

      const expectedProof = signPeerHealthProof(
        deps.clusterId,
        deps.clusterKey,
        nonce,
        normalizeSocketHostPort("127.0.0.1", addr.port)!,
        healthBodyText
      );
      expect(healthRes.headers.get("x-nomsod-peer-proof")).toBe(expectedProof);

      // 2. Unauthenticated /internal/sync/digest is rejected with 401
      const unauthRes = await fetch(`${baseUrl}/internal/sync/digest`);
      expect(unauthRes.status).toBe(401);

      // 3. Authenticated /internal/sync/digest returns signed 200 with store digests
      const auth = createPeerRequestAuth(deps.clusterId, deps.clusterKey, "GET", baseUrl, "/internal/sync/digest");
      const digestRes = await fetch(`${baseUrl}/internal/sync/digest`, {
        headers: auth.headers
      });
      expect(digestRes.status).toBe(200);
      const digestBodyText = await digestRes.text();
      const sig = digestRes.headers.get("x-nomsod-peer-sig") || "";
      expect(
        verifyPeerResponseSig(
          deps.clusterId,
          deps.clusterKey,
          auth.reqNonce,
          200,
          Buffer.from(digestBodyText, "utf8"),
          sig
        )
      ).toBe(true);
      const digestJson = JSON.parse(digestBodyText);
      expect(digestJson.ok).toBe(true);
      expect(digestJson.stores.memories.count).toBe(5);
      expect(digestJson.stores.relays.enabled).toBe(1);
      expect(digestJson.stores.secrets.count).toBe(2);

      // 4. Authenticated /internal/support/sessions exports support records
      const supAuth = createPeerRequestAuth(deps.clusterId, deps.clusterKey, "GET", baseUrl, "/internal/support/sessions");
      const supRes = await fetch(`${baseUrl}/internal/support/sessions`, {
        headers: supAuth.headers
      });
      expect(supRes.status).toBe(200);
      const supJson = (await supRes.json()) as any;
      expect(supJson.ok).toBe(true);
      expect(supJson.records).toHaveLength(1);
      expect(supJson.records[0].sessionId).toBe("sup_abc");
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

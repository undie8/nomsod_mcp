import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { URL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OAuthService } from "../src/gateway/oauth.js";
import { OAuthStore } from "../src/gateway/oauth-store.js";
import { ClusterDashboard } from "../src/supervisor/dashboard.js";
import { ClusterProfileStore } from "../src/supervisor/profile-store.js";
import { ClusterSessionStore } from "../src/supervisor/session-store.js";
import { ClusterMemoryStore } from "../src/supervisor/memory-store.js";
import { ClusterSshMeshStore } from "../src/supervisor/ssh-mesh-store.js";
import { ClusterUpstreamMcpStore } from "../src/supervisor/upstream-mcp-store.js";
import { ClusterRelayStore } from "../src/supervisor/relay-store.js";

const tempDirs: string[] = [];
const servers: http.Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeIdToken(payload: Record<string, unknown>): string {
  const h = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${h}.${p}.sig`;
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>(resolve => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("Phase 3 — Dashboard UX, Command Palette, Release Cockpit & All /dashboard/api/* Routes", () => {
  it("covers all 10+ dashboard API routes with auth/CSRF enforcement and renders upgraded monochrome UI", async () => {
    const root = await makeTempDir("nomsod-dash-p3-");
    const store = new OAuthStore(path.join(root, "oauth.json"), "cluster-key-123456");
    await store.load();

    let lastNonce = "";
    const fakeFetch: typeof fetch = async () => {
      const idToken = makeFakeIdToken({
        iss: "https://accounts.google.com",
        aud: "test-google-client-id",
        exp: Math.floor(Date.now() / 1000) + 600,
        nonce: lastNonce,
        email_verified: true,
        email: "owner@example.com"
      });
      return new Response(JSON.stringify({ id_token: idToken }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    };

    const profileStore = new ClusterProfileStore({ rootDir: root, nodeName: "Undie" });
    const sessionStore = new ClusterSessionStore({ rootDir: root, nodeName: "Undie" });
    const memoryStore = new ClusterMemoryStore({ rootDir: root, nodeName: "Undie" });
    const sshMeshStore = new ClusterSshMeshStore({
      rootDir: root,
      nodeName: "Undie",
      clusterId: "test-cluster",
      clusterKey: "cluster-key-123456",
      resolvePeers: async () => [],
      enabled: false
    });
    const upstreamMcpStore = new ClusterUpstreamMcpStore({
      rootDir: root,
      nodeName: "Undie",
      clusterKey: "cluster-key-123456",
      resolvePeers: async () => []
    });
    const relayStore = new ClusterRelayStore({
      rootDir: root,
      nodeName: "Undie",
      clusterKey: "cluster-key-123456",
      resolvePeers: async () => [],
      fetchImpl: async () => new Response("ok", { status: 200 })
    });

    await Promise.all([
      profileStore.initialize(),
      sessionStore.initialize(),
      memoryStore.initialize(),
      sshMeshStore.initialize(),
      upstreamMcpStore.initialize(),
      relayStore.initialize()
    ]);

    await upstreamMcpStore.save({
      id: "demo-mcp",
      name: "Demo Upstream",
      transport: "stdio",
      command: "node",
      args: ["-v"],
      enabled: true
    });
    await relayStore.save({
      id: "demo-relay",
      name: "Demo Webhook",
      provider: "webhook",
      config: { url: "https://hooks.example.com/test" },
      enabled: true
    });

    const createSupportSession = vi.fn().mockResolvedValue({
      sessionId: "sup_test1",
      deviceId: "support_test1",
      label: "Guest PC",
      persistent: true,
      supportMode: "persistent",
      status: "pending",
      redeemExpiresAt: new Date(Date.now() + 600_000).toISOString(),
      expiresAt: null,
      cmdUrl: "https://example.com/cmd",
      ps1Url: "https://example.com/ps1",
      oneLiner: "irm 'https://example.com/ps1' | iex"
    });
    const renameSupportSession = vi.fn().mockResolvedValue({
      ok: true,
      sessionId: "sup_test1",
      deviceId: "support_test1",
      label: "Renamed PC"
    });
    const revokeSupportSession = vi.fn().mockResolvedValue({
      ok: true,
      status: "revoked",
      disconnected: true
    });
    const listSshTargets = vi.fn().mockReturnValue({
      targets: [
        {
          id: "nas1",
          deviceId: "ssh_nas1",
          displayName: "NAS 1",
          host: "100.64.0.5",
          port: 22,
          username: "admin",
          platform: "linux",
          online: true,
          updatedAtMs: Date.now()
        }
      ],
      setupCommands: { posix: "echo key >> ~/.ssh/authorized_keys", windows: "echo key" }
    });
    const saveSshTarget = vi.fn().mockResolvedValue({
      ok: true,
      target: { id: "nas2", deviceId: "ssh_nas2", displayName: "NAS 2", host: "100.64.0.6", port: 22, username: "admin", platform: "linux", online: false, updatedAtMs: Date.now() },
      setupCommands: { posix: "echo key", windows: "echo key" }
    });
    const testSshTarget = vi.fn().mockResolvedValue({
      ok: true,
      id: "nas1",
      deviceId: "ssh_nas1",
      platform: "linux",
      latencyMs: 12
    });
    const deleteSshTarget = vi.fn().mockResolvedValue({
      ok: true,
      id: "nas1",
      deviceId: "ssh_nas1"
    });
    const syncSshTargetKeys = vi.fn().mockResolvedValue({
      ok: true,
      synced: 1,
      failed: 0,
      results: []
    });
    const syncClusterRepos = vi.fn().mockResolvedValue({
      ok: true,
      results: [{ node: "mac", status: "synced", detail: "48138f0 -> 13cb372" }]
    });

    let baseUrl = "";
    let oauth!: OAuthService;
    let dashboard!: ClusterDashboard;

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", baseUrl);
      if (await oauth.handle(req, res, url)) return;
      if (await dashboard.handle(req, res, url)) return;
      res.writeHead(404);
      res.end("not_found");
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind");
    baseUrl = `http://127.0.0.1:${addr.port}`;

    oauth = new OAuthService(baseUrl, "owner-secret-key", store, {
      googleAuth: {
        clientId: "test-google-client-id",
        clientSecret: "test-google-client-secret",
        allowedEmails: ["owner@example.com"]
      },
      fetchImpl: fakeFetch
    });

    dashboard = new ClusterDashboard({
      oauth,
      nodeName: "Undie",
      clusterId: "test-cluster",
      version: "0.4.111",
      publicBaseUrl: baseUrl,
      createSupportSession,
      renameSupportSession,
      revokeSupportSession,
      listSshTargets,
      saveSshTarget,
      testSshTarget,
      deleteSshTarget,
      syncSshTargetKeys,
      syncClusterRepos,
      getClusterReleaseStatus: () => ({
        activeReleaseId: "rel-20261212-1",
        runtimeAlive: true,
        tunnelReady: true,
        drainRecommended: false,
        consistent: true,
        missingDevices: 0,
        peers: [{ gatewayNode: "mac", reachable: true, devices: 2, tunnelReady: true }]
      }),
      listDevices: () => [
        { deviceId: "d1", displayName: "Undie", platform: "win32", arch: "x64", version: "0.4.111", online: true }
      ],
      isTunnelReady: () => true,
      isRuntimeAlive: () => true,
      profileStore,
      sessionStore,
      memoryStore,
      sshMeshStore,
      upstreamMcpStore,
      relayStore
    });

    // Sign in to obtain dashboard cookie
    const loginRes = await fetch(`${baseUrl}/dashboard/login`, { redirect: "manual" });
    const googleLoc = new URL(loginRes.headers.get("location")!);
    const gState = googleLoc.searchParams.get("state")!;
    lastNonce = googleLoc.searchParams.get("nonce")!;
    const bindCookie = (loginRes.headers.get("set-cookie") || "").split(";")[0];
    const cbRes = await fetch(
      `${baseUrl}/oauth/google/callback?code=fake-code&state=${encodeURIComponent(gState)}`,
      { redirect: "manual", headers: { cookie: bindCookie } }
    );
    const setCookies = cbRes.headers.getSetCookie ? cbRes.headers.getSetCookie() : [cbRes.headers.get("set-cookie") || ""];
    const dashCookie = (setCookies.find(c => c.startsWith("nomsod_dash=")) || "").split(";")[0];

    const postHeaders = {
      cookie: dashCookie,
      "content-type": "application/json",
      origin: baseUrl,
      "x-nomsod-action": "1"
    };

    // 1. Authenticated HTML contains Command Palette, custom dialog, smart polling, and NO native prompt/confirm
    const html = await (await fetch(`${baseUrl}/main`, { headers: { cookie: dashCookie } })).text();
    expect(html).toContain("cmdBackdrop");
    expect(html).toContain("dialogBackdrop");
    expect(html).toContain("document.hidden");
    expect(html).toContain("isFormControlFocusedInList");
    expect(html).not.toContain("window.prompt(");
    expect(html).not.toContain("window.confirm(");
    expect(html).not.toMatch(/[^a-zA-Z0-9_.]confirm\(/);

    // 2. Release Cockpit surfaced in /dashboard/api/ssh-mesh
    const meshRes = await fetch(`${baseUrl}/dashboard/api/ssh-mesh`, { headers: { cookie: dashCookie } });
    expect(meshRes.status).toBe(200);
    const meshBody = (await meshRes.json()) as any;
    expect(meshBody.releaseCockpit).toMatchObject({
      activeReleaseId: "rel-20261212-1",
      runtimeAlive: true,
      tunnelReady: true,
      drainRecommended: false,
      consistent: true
    });
    expect(meshBody.syncReposEnabled).toBe(true);

    // 3. POST /dashboard/api/cluster/sync-repos (CSRF + happy path)
    const syncCsrf = await fetch(`${baseUrl}/dashboard/api/cluster/sync-repos`, {
      method: "POST",
      headers: { cookie: dashCookie, "content-type": "application/json", origin: baseUrl },
      body: "{}"
    });
    expect(syncCsrf.status).toBe(403);
    const syncOk = await fetch(`${baseUrl}/dashboard/api/cluster/sync-repos`, {
      method: "POST",
      headers: postHeaders,
      body: "{}"
    });
    expect(syncOk.status).toBe(200);
    expect(await syncOk.json()).toMatchObject({ ok: true });

    // 4. POST /dashboard/api/upstream-mcp/toggle
    const upToggle = await fetch(`${baseUrl}/dashboard/api/upstream-mcp/toggle`, {
      method: "POST",
      headers: postHeaders,
      body: JSON.stringify({ id: "demo-mcp", enabled: false })
    });
    expect(upToggle.status).toBe(200);
    expect(await upToggle.json()).toMatchObject({ ok: true, id: "demo-mcp", enabled: false });

    // 5. POST /dashboard/api/relay/toggle & /dashboard/api/relay/test
    const relToggle = await fetch(`${baseUrl}/dashboard/api/relay/toggle`, {
      method: "POST",
      headers: postHeaders,
      body: JSON.stringify({ id: "demo-relay", enabled: false })
    });
    expect(relToggle.status).toBe(200);
    expect(await relToggle.json()).toMatchObject({ ok: true, id: "demo-relay", enabled: false });

    const relTest = await fetch(`${baseUrl}/dashboard/api/relay/test`, {
      method: "POST",
      headers: postHeaders,
      body: JSON.stringify({ id: "demo-relay" })
    });
    expect(relTest.status).toBe(200);

    // 6. Support routes: create, rename, revoke
    const supCreate = await fetch(`${baseUrl}/dashboard/api/support/create`, {
      method: "POST",
      headers: postHeaders,
      body: JSON.stringify({ label: "Guest PC", persistent: true })
    });
    expect(supCreate.status).toBe(200);
    expect(await supCreate.json()).toMatchObject({ ok: true, sessionId: "sup_test1" });

    const supRename = await fetch(`${baseUrl}/dashboard/api/support/rename`, {
      method: "POST",
      headers: postHeaders,
      body: JSON.stringify({ sessionIdOrDeviceId: "sup_test1", label: "Renamed PC" })
    });
    expect(supRename.status).toBe(200);
    expect(await supRename.json()).toMatchObject({ ok: true, label: "Renamed PC" });

    const supRevoke = await fetch(`${baseUrl}/dashboard/api/support/revoke`, {
      method: "POST",
      headers: postHeaders,
      body: JSON.stringify({ sessionIdOrDeviceId: "sup_test1" })
    });
    expect(supRevoke.status).toBe(200);
    expect(await supRevoke.json()).toMatchObject({ ok: true, status: "revoked" });

    // 7. SSH Target routes: GET, POST save, test, sync-keys, delete
    const sshGet = await fetch(`${baseUrl}/dashboard/api/ssh-targets`, { headers: { cookie: dashCookie } });
    expect(sshGet.status).toBe(200);
    expect(((await sshGet.json()) as any).targets).toHaveLength(1);

    const sshSave = await fetch(`${baseUrl}/dashboard/api/ssh-targets`, {
      method: "POST",
      headers: postHeaders,
      body: JSON.stringify({ host: "100.64.0.6", username: "admin", displayName: "NAS 2", platform: "linux" })
    });
    expect(sshSave.status).toBe(200);
    expect(await sshSave.json()).toMatchObject({ ok: true });

    const sshTest = await fetch(`${baseUrl}/dashboard/api/ssh-targets/test`, {
      method: "POST",
      headers: postHeaders,
      body: JSON.stringify({ idOrDeviceId: "nas1" })
    });
    expect(sshTest.status).toBe(200);
    expect(await sshTest.json()).toMatchObject({ ok: true, id: "nas1" });

    const sshSync = await fetch(`${baseUrl}/dashboard/api/ssh-targets/sync-keys`, {
      method: "POST",
      headers: postHeaders,
      body: JSON.stringify({ idOrDeviceId: "nas1" })
    });
    expect(sshSync.status).toBe(200);
    expect(await sshSync.json()).toMatchObject({ ok: true, synced: 1 });

    const sshDel = await fetch(`${baseUrl}/dashboard/api/ssh-targets/delete`, {
      method: "POST",
      headers: postHeaders,
      body: JSON.stringify({ idOrDeviceId: "nas1" })
    });
    expect(sshDel.status).toBe(200);
    expect(await sshDel.json()).toMatchObject({ ok: true, id: "nas1" });
  });
});

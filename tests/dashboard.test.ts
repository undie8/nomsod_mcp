import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { URL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { OAuthService } from "../src/gateway/oauth.js";
import { OAuthStore } from "../src/gateway/oauth-store.js";
import { ClusterDashboard } from "../src/supervisor/dashboard.js";
import { ClusterProfileStore } from "../src/supervisor/profile-store.js";
import { ClusterSessionStore } from "../src/supervisor/session-store.js";
import { ClusterMemoryStore } from "../src/supervisor/memory-store.js";
import { ClusterSshMeshStore } from "../src/supervisor/ssh-mesh-store.js";
import { createToolAuditLogger } from "../src/gateway/audit-log.js";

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

describe("ClusterDashboard Google Sign-In & Read-Only API", () => {
  it("blocks unauthenticated API access, completes Google Sign-In via /oauth/google/callback, and serves read-only overview", async () => {
    const root = await makeTempDir("nomsod-dash-test-");
    const store = new OAuthStore(path.join(root, "oauth.json"), "cluster-key-123456");
    await store.load();

    let lastNonce = "";
    const fakeFetch: typeof fetch = async (_input, _init) => {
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
    await Promise.all([
      profileStore.initialize(),
      sessionStore.initialize(),
      memoryStore.initialize(),
      sshMeshStore.initialize()
    ]);

    await profileStore.saveGlobalPolicy({
      content: "# Global AGENTS.md\nAlways verify before claiming done."
    });
    await profileStore.saveGlobalSkill({
      name: "demo-skill",
      content: "---\nname: demo-skill\ndescription: Demo skill\n---\n# Demo\nFull instructions here."
    });
    await memoryStore.saveMemory({
      memoryId: "sample-note",
      title: "Sample Note",
      category: "lesson",
      content: "Safe non-secret lesson"
    });
    const savedSess = await sessionStore.saveSessionCheckpoint({
      title: "Dashboard Toggle Test Session",
      summary: "Testing active/done toggle from UI",
      currentState: "In progress",
      checkpointNote: "Initial checkpoint"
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
    const auditPath = path.join(root, "tool-audit.jsonl");
    const auditLogger = createToolAuditLogger({ filePath: auditPath });
    auditLogger.record({ tool: "list_computers", ok: true, durationMs: 12, deviceId: "d1" });
    auditLogger.record({ tool: "execute_command", ok: false, durationMs: 45, deviceId: "d1", error: "exit 1" });
    await auditLogger.flush();

    await sshMeshStore.upsertNode({
      deviceId: "d-old",
      hostname: "old-laptop",
      platform: "darwin",
      sshUser: "gunn",
      sshPort: 22,
      tailscaleIp: "100.64.0.9",
      lanIps: [],
      clientPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyDataForDashboardTest old@laptop",
      hostPublicKeys: [],
      updatedAtMs: Date.now()
    });

    dashboard = new ClusterDashboard({
      oauth,
      nodeName: "Undie",
      clusterId: "test-cluster",
      version: "0.4.60",
      publicBaseUrl: baseUrl,
      auditLogPath: auditPath,
      listJobs: async () => [{ deviceId: "d1", displayName: "Undie", jobs: [{ jobId: "j1", status: "running", command: "npm test" }] }],
      listBackups: async () => [
        {
          deviceId: "d1",
          displayName: "Undie",
          backupId: "bk-1",
          path: "D:\\Projects\\nomsod mcp\\src\\supervisor\\dashboard.ts",
          sha256: "abc123",
          bytes: 1024,
          reason: "fs.patch",
          createdAtMs: Date.now()
        }
      ],
      createInstallCommand: platform => ({
        platform,
        expiresIn: 600,
        windowsCommand: `$env:NOMSOD_ENROLLMENT_TOKEN='tok'; irm ${baseUrl}/install/windows.ps1 | iex`,
        macosCommand: `curl -fsSL ${baseUrl}/install/macos.sh | NOMSOD_ENROLLMENT_TOKEN='tok' sh`
      }),
      listDevices: () => [
        { deviceId: "d1", displayName: "Undie", platform: "win32", arch: "x64", version: "0.4.60", online: true, capabilities: ["fs.read"] }
      ],
      isTunnelReady: () => true,
      isRuntimeAlive: () => true,
      profileStore,
      sessionStore,
      memoryStore,
      sshMeshStore
    });

    // 1. Unauthenticated / shows Sign In page, API returns 401
    const homeRes = await fetch(`${baseUrl}/`);
    expect(homeRes.status).toBe(200);
    expect(await homeRes.text()).toContain("Sign in with Google");
    expect(homeRes.headers.get("x-frame-options")).toBe("DENY");

    const apiUnauth = await fetch(`${baseUrl}/dashboard/api/overview`);
    expect(apiUnauth.status).toBe(401);

    // 2. Start Google login -> capture redirect state, nonce, and nomsod_gauth cookie
    const loginRes = await fetch(`${baseUrl}/dashboard/login`, { redirect: "manual" });
    expect(loginRes.status).toBe(302);
    const googleLoc = new URL(loginRes.headers.get("location")!);
    expect(googleLoc.origin).toBe("https://accounts.google.com");
    expect(googleLoc.searchParams.get("redirect_uri")).toBe(`${baseUrl}/oauth/google/callback`);
    const gState = googleLoc.searchParams.get("state")!;
    lastNonce = googleLoc.searchParams.get("nonce")!;
    const bindCookie = (loginRes.headers.get("set-cookie") || "").split(";")[0];

    // 3. Complete callback -> receives HttpOnly nomsod_dash session cookie
    const cbRes = await fetch(
      `${baseUrl}/oauth/google/callback?code=fake-code&state=${encodeURIComponent(gState)}`,
      { redirect: "manual", headers: { cookie: bindCookie } }
    );
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get("location")).toBe("/");
    const setCookies = cbRes.headers.getSetCookie ? cbRes.headers.getSetCookie() : [cbRes.headers.get("set-cookie") || ""];
    const dashCookieFull = setCookies.find(c => c.startsWith("nomsod_dash=")) || "";
    expect(dashCookieFull).toContain("HttpOnly");
    const dashCookie = dashCookieFull.split(";")[0];

    // 4. Authenticated API returns cluster overview with zero secrets
    const apiAuthed = await fetch(`${baseUrl}/dashboard/api/overview`, {
      headers: { cookie: dashCookie }
    });
    expect(apiAuthed.status).toBe(200);
    const overview = (await apiAuthed.json()) as any;
    expect(overview.ok).toBe(true);
    expect(overview.email).toBe("owner@example.com");
    expect(overview.devices).toHaveLength(1);
    expect(overview.memories).toHaveLength(1);
    expect(JSON.stringify(overview)).not.toContain("owner-secret-key");
    expect(JSON.stringify(overview)).not.toContain("test-google-client-secret");

    // 5. Full detail endpoints for session, memory, and skill
    const detailRes = await fetch(
      `${baseUrl}/dashboard/api/session?id=${encodeURIComponent(savedSess.sessionId)}&mode=full`,
      { headers: { cookie: dashCookie } }
    );
    expect(detailRes.status).toBe(200);
    const detailBody = (await detailRes.json()) as any;
    expect(detailBody.found).toBe(true);
    expect(detailBody.session.currentState).toBe("In progress");
    expect(detailBody.session.checkpoints).toHaveLength(1);

    const memDetailRes = await fetch(`${baseUrl}/dashboard/api/memory?id=sample-note`, {
      headers: { cookie: dashCookie }
    });
    expect(memDetailRes.status).toBe(200);
    expect(((await memDetailRes.json()) as any).memory.content).toBe("Safe non-secret lesson");

    const policyRes = await fetch(`${baseUrl}/dashboard/api/policy`, {
      headers: { cookie: dashCookie }
    });
    expect(policyRes.status).toBe(200);
    expect(await policyRes.json()).toMatchObject({
      exists: true,
      file: "AGENTS.md"
    });

    const skillDetailRes = await fetch(`${baseUrl}/dashboard/api/skill?name=demo-skill`, {
      headers: { cookie: dashCookie }
    });
    expect(skillDetailRes.status).toBe(200);
    expect(((await skillDetailRes.json()) as any).content).toContain("Full instructions here.");

    // 5b. Install command generation enforces CSRF and returns 10-min command
    const enrollCsrfFail = await fetch(`${baseUrl}/dashboard/api/enroll`, {
      method: "POST",
      headers: { cookie: dashCookie, "content-type": "application/json", origin: baseUrl },
      body: JSON.stringify({ platform: "windows" })
    });
    expect(enrollCsrfFail.status).toBe(403);

    const enrollOk = await fetch(`${baseUrl}/dashboard/api/enroll`, {
      method: "POST",
      headers: {
        cookie: dashCookie,
        "content-type": "application/json",
        origin: baseUrl,
        "x-nomsod-action": "1"
      },
      body: JSON.stringify({ platform: "macos" })
    });
    expect(enrollOk.status).toBe(200);
    expect(await enrollOk.json()).toMatchObject({
      ok: true,
      platform: "macos",
      expiresIn: 600
    });

    // 5c. Activity endpoint returns recent audit entries (supports errorsOnly) and running jobs
    const actAll = await fetch(`${baseUrl}/dashboard/api/activity?limit=10`, {
      headers: { cookie: dashCookie }
    });
    expect(actAll.status).toBe(200);
    const actAllBody = (await actAll.json()) as any;
    expect(actAllBody.entries).toHaveLength(2);
    expect(actAllBody.entries[0].tool).toBe("execute_command");
    expect(actAllBody.entries[0].deviceName).toBe("Undie");
    expect(actAllBody.jobs[0].jobs[0].jobId).toBe("j1");

    const actErr = await fetch(`${baseUrl}/dashboard/api/activity?errorsOnly=1`, {
      headers: { cookie: dashCookie }
    });
    expect(actErr.status).toBe(200);
    expect(((await actErr.json()) as any).entries).toHaveLength(1);

    const bkRes = await fetch(`${baseUrl}/dashboard/api/backups`, {
      headers: { cookie: dashCookie }
    });
    expect(bkRes.status).toBe(200);
    expect(((await bkRes.json()) as any).backups[0]).toMatchObject({
      backupId: "bk-1",
      displayName: "Undie",
      reason: "fs.patch"
    });

    // 5d. SSH Mesh diagnostics & CSRF-protected revoke
    const sshRes = await fetch(`${baseUrl}/dashboard/api/ssh-mesh`, {
      headers: { cookie: dashCookie }
    });
    expect(sshRes.status).toBe(200);
    const sshBody = (await sshRes.json()) as any;
    expect(sshBody.stores).toHaveLength(4);
    expect(sshBody.nodes.some((n: any) => n.deviceId === "d-old" && !n.revoked)).toBe(true);

    const revFail = await fetch(`${baseUrl}/dashboard/api/ssh-mesh/revoke`, {
      method: "POST",
      headers: { cookie: dashCookie, "content-type": "application/json", origin: baseUrl },
      body: JSON.stringify({ deviceId: "d-old" })
    });
    expect(revFail.status).toBe(403);

    const revOk = await fetch(`${baseUrl}/dashboard/api/ssh-mesh/revoke`, {
      method: "POST",
      headers: { cookie: dashCookie, "content-type": "application/json", origin: baseUrl, "x-nomsod-action": "1" },
      body: JSON.stringify({ deviceId: "d-old" })
    });
    expect(revOk.status).toBe(200);
    expect(await revOk.json()).toMatchObject({ ok: true, deviceId: "d-old", revoked: true });

    // 6. Status toggle enforces CSRF (Origin + X-Nomsod-Action header) & auth
    const unauthToggle = await fetch(`${baseUrl}/dashboard/api/session/status`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: baseUrl, "x-nomsod-action": "1" },
      body: JSON.stringify({ sessionId: savedSess.sessionId, status: "done" })
    });
    expect(unauthToggle.status).toBe(401);

    const noHeaderToggle = await fetch(`${baseUrl}/dashboard/api/session/status`, {
      method: "POST",
      headers: { cookie: dashCookie, "content-type": "application/json", origin: baseUrl },
      body: JSON.stringify({ sessionId: savedSess.sessionId, status: "done" })
    });
    expect(noHeaderToggle.status).toBe(403);

    const badOriginToggle = await fetch(`${baseUrl}/dashboard/api/session/status`, {
      method: "POST",
      headers: {
        cookie: dashCookie,
        "content-type": "application/json",
        origin: "https://evil.example",
        "x-nomsod-action": "1"
      },
      body: JSON.stringify({ sessionId: savedSess.sessionId, status: "done" })
    });
    expect(badOriginToggle.status).toBe(403);

    const invalidStatusToggle = await fetch(`${baseUrl}/dashboard/api/session/status`, {
      method: "POST",
      headers: {
        cookie: dashCookie,
        "content-type": "application/json",
        origin: baseUrl,
        "x-nomsod-action": "1"
      },
      body: JSON.stringify({ sessionId: savedSess.sessionId, status: "deleted" })
    });
    expect(invalidStatusToggle.status).toBe(400);

    // 7. Valid active -> done -> active toggle
    const markDoneRes = await fetch(`${baseUrl}/dashboard/api/session/status`, {
      method: "POST",
      headers: {
        cookie: dashCookie,
        "content-type": "application/json",
        origin: baseUrl,
        "x-nomsod-action": "1"
      },
      body: JSON.stringify({ sessionId: savedSess.sessionId, status: "done" })
    });
    expect(markDoneRes.status).toBe(200);
    expect(await markDoneRes.json()).toMatchObject({
      ok: true,
      sessionId: savedSess.sessionId,
      status: "done",
      changed: true
    });
    expect((await sessionStore.getSession({ sessionId: savedSess.sessionId })).session?.status).toBe("done");

    const reopenRes = await fetch(`${baseUrl}/dashboard/api/session/status`, {
      method: "POST",
      headers: {
        cookie: dashCookie,
        "content-type": "application/json",
        origin: baseUrl,
        "x-nomsod-action": "1"
      },
      body: JSON.stringify({ sessionId: savedSess.sessionId, status: "active" })
    });
    expect(reopenRes.status).toBe(200);
    expect(await reopenRes.json()).toMatchObject({
      ok: true,
      sessionId: savedSess.sessionId,
      status: "active",
      changed: true
    });
    expect((await sessionStore.getSession({ sessionId: savedSess.sessionId })).session?.status).toBe("active");

    // 8. Logout clears cookie (same-origin POST)
    const logoutRes = await fetch(`${baseUrl}/dashboard/logout`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie: dashCookie, origin: baseUrl }
    });
    expect(logoutRes.status).toBe(302);
    expect(logoutRes.headers.get("set-cookie")).toContain("Max-Age=0");
  });
});

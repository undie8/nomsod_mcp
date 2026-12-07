import type { IncomingMessage, ServerResponse } from "node:http";
import type { URL } from "node:url";
import type { OAuthService } from "../gateway/oauth.js";
import type { ClusterProfileStore } from "./profile-store.js";
import type { ClusterSessionStore } from "./session-store.js";
import type { ClusterMemoryStore } from "./memory-store.js";
import type { ClusterSshMeshStore } from "./ssh-mesh-store.js";

export interface DashboardDeps {
  oauth: OAuthService;
  nodeName: string;
  clusterId: string;
  version: string;
  listDevices: () => Array<{
    deviceId: string;
    displayName: string;
    platform: string;
    arch: string;
    version?: string;
    online: boolean;
    capabilities?: string[];
    lastSeenAt?: string;
  }>;
  isTunnelReady: () => boolean;
  isRuntimeAlive: () => boolean;
  profileStore: ClusterProfileStore;
  sessionStore: ClusterSessionStore;
  memoryStore: ClusterMemoryStore;
  sshMeshStore: ClusterSshMeshStore;
}

const DASHBOARD_CSP =
  "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sendHtml(res: ServerResponse, status: number, html: string, extraHeaders?: Record<string, string>): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": DASHBOARD_CSP,
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    ...(extraHeaders || {})
  });
  res.end(html);
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff"
  });
  res.end(JSON.stringify(value));
}

function renderLoginPage(version: string, googleEnabled: boolean): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Nomsod MCP — Sign In</title>
<style>
  :root { color-scheme: dark; }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: #0b1020; color: #e6ecff; }
  .card { width: 100%; max-width: 380px; background: #131b31; border: 1px solid #253256;
    border-radius: 16px; padding: 32px 28px; box-shadow: 0 20px 50px rgba(0,0,0,0.45); text-align:center; }
  h1 { margin: 0 0 6px; font-size: 22px; }
  .sub { color: #8fa2cc; font-size: 13px; margin: 0 0 24px; }
  .btn { display:inline-block; width:100%; box-sizing:border-box; padding: 12px 16px; border-radius: 10px;
    background: #3b82f6; color: #fff; text-decoration:none; font-weight: 600; font-size: 15px; }
  .btn:hover { background: #2563eb; }
  .note { margin-top: 18px; font-size: 12px; color: #7f91ba; line-height: 1.5; }
</style>
</head>
<body>
  <div class="card">
    <h1>Nomsod MCP</h1>
    <p class="sub">Cluster Status Dashboard &middot; v${escapeHtml(version)}</p>
    ${
      googleEnabled
        ? `<a class="btn" href="/dashboard/login">Sign in with Google</a>
           <p class="note">Protected by your owner email allowlist (read-only view, no secrets exposed).</p>`
        : `<p class="note">Google Email Sign-In is not configured on this node.</p>`
    }
  </div>
</body>
</html>`;
}

function renderDashboardPage(version: string, email: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Nomsod MCP — Cluster Dashboard</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin:0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: #0b1020; color: #e6ecff; line-height: 1.45; }
  header { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:12px;
    padding: 16px 24px; background: #10172b; border-bottom: 1px solid #1f2b4a; }
  .brand { display:flex; align-items:center; gap:10px; }
  .brand h1 { margin:0; font-size: 18px; }
  .pill { font-size:12px; padding:3px 9px; border-radius:999px; background:#1c294a; color:#9db4e8; }
  .pill.ok { background:#0f3a2e; color:#5eead4; }
  .pill.warn { background:#452c0f; color:#fcd34d; }
  .actions { display:flex; align-items:center; gap:10px; font-size:13px; color:#94a6ce; }
  button { background:#1d2b4f; color:#e6ecff; border:1px solid #2e4170; border-radius:8px;
    padding:7px 12px; cursor:pointer; font-size:13px; }
  button:hover { background:#273a69; }
  main { max-width: 1120px; margin: 0 auto; padding: 20px; display:grid; gap:18px; }
  .banner { padding: 12px 16px; border-radius: 12px; font-size: 14px; border: 1px solid #233257; background:#131c33; }
  .banner.ok { border-color:#155e4c; background:#0d2923; color:#86efac; }
  .banner.warn { border-color:#854d0e; background:#2b1e0a; color:#fde68a; }
  .grid { display:grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap:12px; }
  .card { background:#131b31; border:1px solid #223055; border-radius:12px; padding:14px 16px; }
  .card h3 { margin:0 0 6px; font-size:14px; color:#9eb2de; font-weight:600; }
  .big { font-size:24px; font-weight:700; }
  .meta { font-size:12px; color:#879ac4; margin-top:4px; }
  .panel { background:#131b31; border:1px solid #223055; border-radius:12px; padding:16px; }
  .panel-head { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:10px; margin-bottom:12px; }
  .tabs { display:flex; gap:8px; }
  .tab.active { background:#3b82f6; border-color:#3b82f6; color:#fff; }
  input[type=search] { background:#0d1426; color:#e6ecff; border:1px solid #2b3b66; border-radius:8px;
    padding:7px 11px; font-size:13px; min-width:220px; }
  .list { display:grid; gap:10px; }
  .row { padding:12px; border-radius:10px; background:#0e1529; border:1px solid #1e2a4a; }
  .row-top { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px; }
  .row-title { font-weight:600; font-size:14px; }
  .row-desc { font-size:13px; color:#a4b5db; margin-top:5px; white-space:pre-wrap; word-break:break-word; }
  .tags { display:flex; flex-wrap:wrap; gap:5px; margin-top:7px; }
  .tag { font-size:11px; padding:2px 7px; border-radius:6px; background:#1b2848; color:#9eb8f0; }
</style>
</head>
<body>
<header>
  <div class="brand">
    <h1>Nomsod MCP</h1>
    <span class="pill">v${escapeHtml(version)}</span>
    <span id="statusPill" class="pill">Loading...</span>
  </div>
  <div class="actions">
    <span>${escapeHtml(email)}</span>
    <button id="refreshBtn" type="button">Refresh</button>
    <form method="POST" action="/dashboard/logout" style="margin:0">
      <button type="submit">Sign out</button>
    </form>
  </div>
</header>
<main>
  <div id="alertBanner" class="banner">Loading cluster health...</div>
  <section>
    <div id="deviceGrid" class="grid"></div>
  </section>
  <section>
    <div id="storeGrid" class="grid"></div>
  </section>
  <section class="panel">
    <div class="panel-head">
      <div class="tabs">
        <button class="tab active" data-tab="sessions" type="button">Sessions</button>
        <button class="tab" data-tab="memories" type="button">Long-Term Memories</button>
        <button class="tab" data-tab="skills" type="button">Global Skills</button>
      </div>
      <input id="searchBox" type="search" placeholder="Search sessions / memories..." />
    </div>
    <div id="listContainer" class="list"></div>
  </section>
</main>
<script>
let currentTab = "sessions";
let lastData = null;

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function fmtTime(ms) {
  if (!ms) return "-";
  try { return new Date(ms).toLocaleString(); } catch { return "-"; }
}

function renderList() {
  const box = document.getElementById("listContainer");
  box.innerHTML = "";
  if (!lastData) return;

  if (currentTab === "sessions") {
    const items = lastData.sessions || [];
    if (!items.length) { box.appendChild(el("div", "meta", "No sessions matched.")); return; }
    for (const s of items) {
      const row = el("div", "row");
      const top = el("div", "row-top");
      top.appendChild(el("div", "row-title", s.title));
      const badge = el("span", "pill " + (s.status === "active" ? "ok" : ""), s.status + (s.staleDays ? " (stale " + s.staleDays + "d)" : ""));
      top.appendChild(badge);
      row.appendChild(top);
      row.appendChild(el("div", "row-desc", s.matchSnippet || s.summaryPreview || ""));
      row.appendChild(el("div", "meta", "Node: " + s.originNode + " · Checkpoints: " + s.checkpointCount + " · Updated: " + fmtTime(s.updatedAtMs)));
      if (s.tags && s.tags.length) {
        const tg = el("div", "tags");
        for (const t of s.tags) tg.appendChild(el("span", "tag", t));
        row.appendChild(tg);
      }
      box.appendChild(row);
    }
  } else if (currentTab === "memories") {
    const items = lastData.memories || [];
    if (!items.length) { box.appendChild(el("div", "meta", "No long-term memories yet.")); return; }
    for (const m of items) {
      const row = el("div", "row");
      const top = el("div", "row-top");
      top.appendChild(el("div", "row-title", m.title));
      top.appendChild(el("span", "pill", m.category));
      row.appendChild(top);
      row.appendChild(el("div", "row-desc", m.matchSnippet || m.preview || ""));
      row.appendChild(el("div", "meta", "ID: " + m.memoryId + " · Node: " + m.originNode + " · Updated: " + fmtTime(m.updatedAtMs)));
      if (m.tags && m.tags.length) {
        const tg = el("div", "tags");
        for (const t of m.tags) tg.appendChild(el("span", "tag", t));
        row.appendChild(tg);
      }
      box.appendChild(row);
    }
  } else {
    const items = lastData.skills || [];
    if (!items.length) { box.appendChild(el("div", "meta", "No global skills.")); return; }
    for (const sk of items) {
      const row = el("div", "row");
      const top = el("div", "row-top");
      top.appendChild(el("div", "row-title", sk.name));
      top.appendChild(el("span", "pill", (sk.files || []).length + " file(s)"));
      row.appendChild(top);
      row.appendChild(el("div", "row-desc", sk.description || ""));
      box.appendChild(row);
    }
  }
}

async function loadOverview() {
  const q = document.getElementById("searchBox").value.trim();
  const url = "/dashboard/api/overview" + (q ? "?q=" + encodeURIComponent(q) : "");
  const res = await fetch(url, { credentials: "same-origin" });
  if (res.status === 401) { location.reload(); return; }
  const data = await res.json();
  lastData = data;

  const pill = document.getElementById("statusPill");
  pill.className = "pill " + (data.ok ? "ok" : "warn");
  pill.textContent = data.ok ? "Cluster OK" : (data.alerts.length + " Alert(s)");

  const banner = document.getElementById("alertBanner");
  banner.className = "banner " + (data.ok ? "ok" : "warn");
  banner.textContent = data.ok
    ? "All systems healthy · Node " + data.nodeName + " (" + data.clusterId + ") · Tunnel Ready"
    : "Alerts: " + data.alerts.join(" | ");

  const dg = document.getElementById("deviceGrid");
  dg.innerHTML = "";
  for (const d of data.devices || []) {
    const c = el("div", "card");
    const top = el("div", "row-top");
    top.appendChild(el("h3", "", d.displayName));
    top.appendChild(el("span", "pill " + (d.online ? "ok" : "warn"), d.online ? "ONLINE" : "OFFLINE"));
    c.appendChild(top);
    c.appendChild(el("div", "big", "v" + (d.version || "?")));
    c.appendChild(el("div", "meta", d.platform + " / " + d.arch + " · " + (d.capabilitiesCount || 0) + " capabilities"));
    dg.appendChild(c);
  }

  const sg = document.getElementById("storeGrid");
  sg.innerHTML = "";
  const cards = [
    ["Global Skills", String(data.stores.profile.skillCount), data.stores.profile.lastSyncError || "Synced OK"],
    ["Work Sessions", data.stores.sessions.activeSessions + " / " + data.stores.sessions.totalSessions, "Active / Total"],
    ["Long-Term Memories", String(data.stores.memories.totalMemories), data.stores.memories.lastSyncError || "Synced OK"],
    ["SSH Mesh Nodes", String(data.stores.sshMesh.activeNodes), data.stores.sshMesh.lastSyncError || "Active"]
  ];
  for (const [title, val, meta] of cards) {
    const c = el("div", "card");
    c.appendChild(el("h3", "", title));
    c.appendChild(el("div", "big", val));
    c.appendChild(el("div", "meta", meta));
    sg.appendChild(c);
  }

  renderList();
}

for (const btn of document.querySelectorAll(".tab")) {
  btn.addEventListener("click", () => {
    for (const b of document.querySelectorAll(".tab")) b.classList.remove("active");
    btn.classList.add("active");
    currentTab = btn.dataset.tab;
    renderList();
  });
}
document.getElementById("refreshBtn").addEventListener("click", () => loadOverview());
let searchTimer = null;
document.getElementById("searchBox").addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => loadOverview(), 250);
});

loadOverview();
setInterval(loadOverview, 15000);
</script>
</body>
</html>`;
}

export class ClusterDashboard {
  constructor(private readonly deps: DashboardDeps) {}

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const method = (req.method || "GET").toUpperCase();

    if (method === "GET" && (url.pathname === "/" || url.pathname === "/dashboard")) {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendHtml(res, 200, renderLoginPage(this.deps.version, this.deps.oauth.isGoogleAuthEnabled()));
        return true;
      }
      sendHtml(res, 200, renderDashboardPage(this.deps.version, session.email));
      return true;
    }

    if (method === "GET" && url.pathname === "/dashboard/login") {
      this.deps.oauth.startDashboardGoogleLogin(res);
      return true;
    }

    if (method === "POST" && url.pathname === "/dashboard/logout") {
      res.writeHead(302, {
        location: "/",
        "cache-control": "no-store",
        "set-cookie": this.deps.oauth.clearDashboardCookieHeader()
      });
      res.end();
      return true;
    }

    if (method === "GET" && url.pathname === "/dashboard/api/overview") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }

      const query = (url.searchParams.get("q") || "").trim() || undefined;
      const devices = this.deps.listDevices();
      const onlineDevices = devices.filter(d => d.online);
      const profileSt = this.deps.profileStore.status();
      const sessionsSt = this.deps.sessionStore.status();
      const memoriesSt = this.deps.memoryStore.status();
      const sshMeshSt = this.deps.sshMeshStore.status();
      const tunnelReady = this.deps.isTunnelReady();
      const runtimeAlive = this.deps.isRuntimeAlive();

      const alerts: string[] = [];
      if (!tunnelReady) alerts.push("Cloudflare tunnel is not ready");
      if (!runtimeAlive) alerts.push("Gateway runtime is not alive");
      if (profileSt.lastSyncError) alerts.push(`Profile sync: ${profileSt.lastSyncError}`);
      if (sessionsSt.lastSyncError) alerts.push(`Session sync: ${sessionsSt.lastSyncError}`);
      if (memoriesSt.lastSyncError) alerts.push(`Memory sync: ${memoriesSt.lastSyncError}`);
      if (sshMeshSt.lastSyncError) alerts.push(`SSH Mesh sync: ${sshMeshSt.lastSyncError}`);
      const onlineVersions = Array.from(new Set(onlineDevices.map(d => d.version).filter(Boolean)));
      if (onlineVersions.length > 1) {
        alerts.push(`Version mismatch: ${onlineVersions.join(", ")}`);
      }
      const offline = devices.filter(d => !d.online);
      if (offline.length > 0) {
        alerts.push(`Offline: ${offline.map(d => d.displayName).join(", ")}`);
      }

      const [ctx, sessRes, memRes] = await Promise.all([
        this.deps.profileStore.getGlobalContext({ maxPolicyBytes: 1024, maxSkills: 200 }),
        this.deps.sessionStore.listSessions({ status: "all", query, limit: 30 }),
        this.deps.memoryStore.searchMemories({ query, limit: 30 })
      ]);

      sendJson(res, 200, {
        ok: alerts.length === 0,
        email: session.email,
        nodeName: this.deps.nodeName,
        clusterId: this.deps.clusterId,
        version: this.deps.version,
        tunnelReady,
        alerts,
        devices: devices.map(d => ({
          displayName: d.displayName,
          platform: d.platform,
          arch: d.arch,
          version: d.version,
          online: d.online,
          capabilitiesCount: d.capabilities?.length ?? 0,
          lastSeenAt: d.lastSeenAt
        })),
        stores: {
          profile: { skillCount: profileSt.skillCount, lastSyncError: profileSt.lastSyncError },
          sessions: {
            activeSessions: sessionsSt.activeSessions,
            totalSessions: sessionsSt.totalSessions,
            lastSyncError: sessionsSt.lastSyncError
          },
          memories: { totalMemories: memoriesSt.totalMemories, lastSyncError: memoriesSt.lastSyncError },
          sshMesh: { activeNodes: sshMeshSt.activeNodes, lastSyncError: sshMeshSt.lastSyncError }
        },
        skills: ctx.skills.map(s => ({
          name: s.name,
          description: s.description,
          files: s.files
        })),
        sessions: sessRes.sessions,
        memories: memRes.memories
      });
      return true;
    }

    return false;
  }
}

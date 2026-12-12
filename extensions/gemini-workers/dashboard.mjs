#!/usr/bin/env node
/**
 * Nomsod Gemini Web Workers — Standalone Mini Web Dashboard (Zero external deps).
 * Runs on 127.0.0.1:8771 (configurable via NOMSOD_WORKERS_UI_PORT).
 */
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkGeminiUsage, launchProfileBrowser } from "./cdp-driver.mjs";
import {
  createTask,
  getPoolBoard,
  loadState,
  pickAvailableAccount,
  reconcileStaleTasks,
  recordAccountUsage,
  sanitizeId,
  setAccountState,
  updateTask,
  upsertAccount,
} from "./store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUNNER_PATH = path.join(__dirname, "runner.mjs");
const PORT = Number(process.env.NOMSOD_WORKERS_UI_PORT || 8771);
const HOST = "127.0.0.1";

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 1024 * 1024) throw new Error("Payload too large");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function buildWorkerPrompt({ taskId, prompt }) {
  return [
    `[NOMSOD_WORKER_TASK:${taskId}]`,
    "You are running as a background Gemini Web Worker dispatched by Nomsod.",
    "Rules:",
    "- Do NOT call worker_task_dispatch (no nested worker spawning).",
    "- Execute the task directly using Nomsod MCP tools as needed.",
    "- Keep large outputs/code in files and report only a concise summary + artifactPaths.",
    `- When finished (or blocked), report your result by calling upstream MCP "gemini-workers" tool "worker_task_report" with { taskId: "${taskId}", status: "done" | "blocked", resultSummary: "...", artifactPaths: [...] }.`,
    "",
    "Task:",
    prompt,
  ].join("\n");
}

const HTML = `<!doctype html>
<html lang="th">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Nomsod Gemini Workers</title>
  <style>
    :root {
      --bg: #0b0f17;
      --panel: #121826;
      --panel-2: #171f31;
      --border: #222d44;
      --text: #e6edf7;
      --muted: #8b9bb8;
      --brand: #0177d3;
      --brand-hover: #138ae6;
      --ok: #10b981;
      --warn: #f59e0b;
      --err: #ef4444;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
      font-size: 14px;
      line-height: 1.5;
    }
    .wrap { max-width: 1120px; margin: 0 auto; padding: 24px 20px 48px; }
    .header {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 12px; padding-bottom: 18px; border-bottom: 1px solid var(--border); margin-bottom: 22px;
    }
    .brand { display: flex; align-items: center; gap: 12px; }
    .logo {
      width: 38px; height: 38px; border-radius: 10px; background: var(--brand);
      display: flex; align-items: center; justify-content: center; color: #fff;
    }
    h1 { margin: 0; font-size: 18px; font-weight: 700; }
    .sub { font-size: 12px; color: var(--muted); }
    .actions { display: flex; gap: 8px; flex-wrap: wrap; }
    button {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 7px 12px; border-radius: 8px; border: 1px solid var(--border);
      background: var(--panel-2); color: var(--text); font-size: 12px; font-weight: 600;
      cursor: pointer; transition: background .15s, border-color .15s;
    }
    button:hover { border-color: #36486b; background: #1d2840; }
    button.primary { background: var(--brand); border-color: var(--brand); color: #fff; }
    button.primary:hover { background: var(--brand-hover); }
    button:disabled { opacity: .55; cursor: not-allowed; }
    .section-title {
      font-size: 13px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em;
      color: var(--muted); margin: 22px 0 12px; display: flex; align-items: center; justify-content: space-between;
    }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 14px; }
    .card {
      background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 16px;
      display: flex; flex-direction: column; gap: 12px;
    }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .email { font-weight: 700; font-size: 14px; word-break: break-all; }
    .meta { font-size: 11px; color: var(--muted); font-family: ui-monospace, monospace; }
    .pill {
      display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 999px;
      font-size: 11px; font-weight: 700; text-transform: uppercase;
    }
    .pill.idle, .pill.done { background: rgba(16,185,129,.16); color: #6ee7b7; }
    .pill.busy, .pill.running { background: rgba(1,119,211,.22); color: #7cc4fa; }
    .pill.cooldown, .pill.blocked { background: rgba(245,158,11,.18); color: #fcd34d; }
    .pill.needs_auth, .pill.failed { background: rgba(239,68,68,.18); color: #fca5a5; }
    .pill.cancelled { background: rgba(139,155,184,.16); color: #94a3b8; }
    .pill.role { background: rgba(148,163,184,.14); color: #cbd5e1; margin-left: 6px; }
    .meter-block { display: flex; flex-direction: column; gap: 4px; }
    .bar { height: 7px; border-radius: 999px; background: #1e293b; overflow: hidden; }
    .bar-fill { height: 100%; border-radius: 999px; background: var(--brand); transition: width .3s; }
    .bar-fill.warn { background: var(--warn); }
    .bar-fill.err { background: var(--err); }
    .countdown { font-size: 11px; color: var(--muted); font-family: ui-monospace, monospace; }
    .card-actions { display: flex; gap: 6px; flex-wrap: wrap; padding-top: 4px; border-top: 1px solid var(--border); }
    .panel { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 16px; }
    textarea, select, input {
      width: 100%; background: #0c1220; color: var(--text); border: 1px solid var(--border);
      border-radius: 8px; padding: 9px 11px; font-family: inherit; font-size: 13px; outline: none;
    }
    textarea:focus, select:focus, input:focus { border-color: var(--brand); }
    .form-grid { display: grid; grid-template-columns: 1fr 220px auto; gap: 10px; margin-top: 10px; align-items: end; }
    @media (max-width: 720px) { .form-grid { grid-template-columns: 1fr; } }
    .task-list { display: flex; flex-direction: column; gap: 10px; }
    .task-item {
      background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 14px;
      display: flex; flex-direction: column; gap: 8px;
    }
    .summary {
      background: #0c1220; border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px;
      font-size: 12.5px; white-space: pre-wrap; max-height: 220px; overflow: auto;
    }
    .toast {
      position: fixed; bottom: 20px; right: 20px; background: #172133; border: 1px solid var(--brand);
      color: #fff; padding: 10px 14px; border-radius: 10px; font-size: 12px; display: none; z-index: 50;
    }
    a { color: #60a5fa; text-decoration: none; }
    a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="header">
      <div class="brand">
        <div class="logo">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/>
          </svg>
        </div>
        <div>
          <h1>Nomsod Gemini Workers</h1>
          <div class="sub" id="hostInfo">Loading pool...</div>
        </div>
      </div>
      <div class="actions">
        <button id="btnRefresh">Refresh</button>
        <button id="btnCheckAll" class="primary">Check All Quotas</button>
      </div>
    </div>

    <div class="section-title">
      <span>Worker Accounts & Live Quota Timers</span>
      <span id="accCount"></span>
    </div>
    <div class="grid" id="accountsGrid"></div>

    <div class="section-title"><span>Quick Dispatch</span></div>
    <div class="panel">
      <textarea id="promptInput" rows="3" placeholder="สั่งงานให้ Gemini Worker ทำเบื้องหลัง (ระบบจะเลือกไอดีที่โควตาเหลือเยอะสุดให้อัตโนมัติ)..."></textarea>
      <div class="form-grid">
        <div>
          <div class="sub" style="margin-bottom:4px;">Target Account</div>
          <select id="accountSelect"><option value="">Auto (Lowest Quota)</option></select>
        </div>
        <div>
          <div class="sub" style="margin-bottom:4px;">Controller Account (optional)</div>
          <input id="controllerInput" placeholder="e.g. main-email@gmail.com" />
        </div>
        <button id="btnDispatch" class="primary" style="height:38px;">Dispatch Task</button>
      </div>
    </div>

    <div class="section-title">
      <span>Recent Tasks</span>
      <span id="taskCount"></span>
    </div>
    <div class="task-list" id="tasksList"></div>
  </div>
  <div class="toast" id="toast"></div>

  <script>
    let latestBoard = null;

    function showToast(msg) {
      const el = document.getElementById("toast");
      el.textContent = msg;
      el.style.display = "block";
      clearTimeout(el._t);
      el._t = setTimeout(() => { el.style.display = "none"; }, 3500);
    }

    function fmtCountdown(iso) {
      if (!iso) return "-";
      const diff = Math.floor((Date.parse(iso) - Date.now()) / 1000);
      if (isNaN(diff)) return "-";
      if (diff <= 0) return "Reset ready";
      const h = Math.floor(diff / 3600);
      const m = Math.floor((diff % 3600) / 60);
      const s = diff % 60;
      return (h > 0 ? h + "h " : "") + String(m).padStart(2, "0") + "m " + String(s).padStart(2, "0") + "s";
    }

    function barClass(pct) {
      if (pct >= 90) return "bar-fill err";
      if (pct >= 70) return "bar-fill warn";
      return "bar-fill";
    }

    async function api(path, body) {
      const res = await fetch(path, body ? {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      } : undefined);
      return await res.json();
    }

    function renderBoard(board) {
      latestBoard = board;
      document.getElementById("hostInfo").textContent =
        "Host: " + board.hostNode + "  |  Updated: " + new Date().toLocaleTimeString();
      document.getElementById("accCount").textContent = board.accounts.length + " account(s)";
      document.getElementById("taskCount").textContent = board.recentTasks.length + " task(s)";

      const sel = document.getElementById("accountSelect");
      const prevSel = sel.value;
      sel.innerHTML = '<option value="">Auto (Lowest Quota)</option>' +
        board.accounts.filter(a => a.role !== "controller").map(a =>
          '<option value="' + a.id + '">' + a.id + ' (' + (a.email || "") + ')</option>'
        ).join("");
      sel.value = prevSel;

      const grid = document.getElementById("accountsGrid");
      grid.innerHTML = board.accounts.map(a => {
        const u = a.usage || {};
        const curPct = typeof u.currentUsedPct === "number" ? u.currentUsedPct : null;
        const wkPct = typeof u.weeklyUsedPct === "number" ? u.weeklyUsedPct : null;
        return \`
          <div class="card">
            <div class="row">
              <div>
                <div class="email">\${a.email || a.id}</div>
                <div class="meta">\${a.id} · \${a.profileName} · \${u.plan || "-"}</div>
              </div>
              <div>
                <span class="pill \${a.status}">\${a.status}</span>
                <span class="pill role">\${a.role || "worker"}</span>
              </div>
            </div>

            <div class="meter-block">
              <div class="row">
                <span class="sub">Current Window</span>
                <span class="meta">\${curPct !== null ? curPct + "%" : "N/A"}</span>
              </div>
              <div class="bar"><div class="\${barClass(curPct || 0)}" style="width:\${curPct || 0}%"></div></div>
              <div class="countdown" data-reset="\${u.currentResetAt || ""}">
                \${u.currentResetText ? u.currentResetText + " · " : ""}<span>\${fmtCountdown(u.currentResetAt)}</span>
              </div>
            </div>

            <div class="meter-block">
              <div class="row">
                <span class="sub">Weekly Limit</span>
                <span class="meta">\${wkPct !== null ? wkPct + "%" : "N/A"}</span>
              </div>
              <div class="bar"><div class="\${barClass(wkPct || 0)}" style="width:\${wkPct || 0}%"></div></div>
              <div class="countdown" data-reset="\${u.weeklyResetAt || ""}">
                \${u.weeklyResetText ? u.weeklyResetText + " · " : ""}<span>\${fmtCountdown(u.weeklyResetAt)}</span>
              </div>
            </div>

            \${a.lastError ? '<div class="meta" style="color:#fca5a5;">' + a.lastError + '</div>' : ''}

            <div class="card-actions">
              <button onclick="checkQuota('\${a.id}')">Check Quota</button>
              <button onclick="takeover('\${a.id}')">Takeover Login</button>
              \${a.status !== "idle" ? '<button onclick="markIdle(\\'' + a.id + '\\')">Set Idle</button>' : ''}
            </div>
          </div>
        \`;
      }).join("");

      const tlist = document.getElementById("tasksList");
      tlist.innerHTML = board.recentTasks.map(t => \`
        <div class="task-item">
          <div class="row">
            <div>
              <strong>\${t.title || t.taskId}</strong>
              <div class="meta">\${t.taskId} · worker: \${t.assignedAccountId}\${t.controllerEmail ? " · from: " + t.controllerEmail : ""}\${t.resultSource ? " · " + t.resultSource : ""}</div>
            </div>
            <div style="display:flex;align-items:center;gap:8px;">
              \${t.tabUrl ? '<a href="' + t.tabUrl + '" target="_blank" rel="noreferrer" class="meta">Open Chat</a>' : ''}
              <span class="pill \${t.status}">\${t.status}</span>
              \${t.status === "running" ? '<button onclick="cancelTask(\\'' + t.taskId + '\\')">Cancel</button>' : ''}
            </div>
          </div>
          \${t.resultSummary ? '<div class="summary">' + t.resultSummary.replace(/</g, "&lt;") + '</div>' : ''}
          \${t.error ? '<div class="meta" style="color:#fca5a5;">Error: ' + t.error + '</div>' : ''}
        </div>
      \`).join("");
    }

    async function refresh() {
      const board = await api("/api/board");
      renderBoard(board);
    }

    window.checkQuota = async (accountId) => {
      showToast("Checking quota for " + (accountId || "all accounts") + "...");
      const res = await api("/api/quota-check", { accountId });
      showToast(res.ok ? "Quota updated" : ("Error: " + res.error));
      await refresh();
    };

    window.takeover = async (accountId) => {
      const res = await api("/api/takeover", { accountId });
      showToast(res.ok ? ("Opened Chrome for " + accountId) : ("Error: " + res.error));
    };

    window.markIdle = async (accountId) => {
      await api("/api/account-status", { accountId, status: "idle" });
      showToast(accountId + " marked idle");
      await refresh();
    };

    window.cancelTask = async (taskId) => {
      await api("/api/cancel", { taskId });
      showToast("Cancelled " + taskId);
      await refresh();
    };

    document.getElementById("btnRefresh").onclick = refresh;
    document.getElementById("btnCheckAll").onclick = () => checkQuota(null);
    document.getElementById("btnDispatch").onclick = async () => {
      const prompt = document.getElementById("promptInput").value.trim();
      if (!prompt) return;
      const accountId = document.getElementById("accountSelect").value || undefined;
      const controllerEmail = document.getElementById("controllerInput").value.trim() || undefined;
      const btn = document.getElementById("btnDispatch");
      btn.disabled = true;
      try {
        const res = await api("/api/dispatch", { prompt, accountId, controllerEmail });
        if (res.ok) {
          document.getElementById("promptInput").value = "";
          showToast("Dispatched " + res.taskId + " -> " + res.assignedAccountId);
          await refresh();
        } else {
          showToast("Error: " + res.error);
        }
      } finally {
        btn.disabled = false;
      }
    };

    setInterval(() => {
      document.querySelectorAll(".countdown[data-reset]").forEach(el => {
        const iso = el.getAttribute("data-reset");
        const span = el.querySelector("span");
        if (iso && span) span.textContent = fmtCountdown(iso);
      });
    }, 1000);

    setInterval(refresh, 5000);
    refresh();
  </script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(HTML);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/board") {
      reconcileStaleTasks();
      sendJson(res, 200, getPoolBoard(20));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/quota-check") {
      const body = await readBody(req);
      const state = loadState();
      const targets = body.accountId
        ? [state.accounts[sanitizeId(body.accountId)]].filter(Boolean)
        : Object.values(state.accounts).filter((a) => a.status !== "busy");
      const results = [];
      for (const acc of targets) {
        const r = await checkGeminiUsage({ profileDir: acc.profileDir, headless: acc.headless });
        if (r.needsAuth) setAccountState(acc.id, { status: "needs_auth", lastError: r.error });
        else if (r.ok && r.usage) recordAccountUsage(acc.id, r.usage);
        results.push({ accountId: acc.id, ok: r.ok });
      }
      sendJson(res, 200, { ok: true, results });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/takeover") {
      const body = await readBody(req);
      const acc = loadState().accounts[sanitizeId(body.accountId)];
      if (!acc) return sendJson(res, 404, { ok: false, error: "Account not found" });
      const launched = await launchProfileBrowser({ profileDir: acc.profileDir, headless: false, detach: true });
      sendJson(res, 200, { ok: true, pid: launched.pid });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/account-status") {
      const body = await readBody(req);
      const updated = upsertAccount({ id: body.accountId, status: body.status, role: body.role });
      sendJson(res, 200, { ok: true, account: updated });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/dispatch") {
      const body = await readBody(req);
      const prompt = String(body.prompt || "").trim();
      if (!prompt) return sendJson(res, 400, { ok: false, error: "Missing prompt" });
      const account = pickAvailableAccount(body.accountId);
      const task = createTask({
        prompt,
        accountId: account.id,
        controllerEmail: body.controllerEmail,
        headless: account.headless,
      });
      const fullPrompt = buildWorkerPrompt({ taskId: task.taskId, prompt });
      updateTask(task.taskId, { dispatchedPrompt: fullPrompt });
      const child = spawn(process.execPath, [RUNNER_PATH, task.taskId], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
      updateTask(task.taskId, { runnerPid: child.pid || null });
      sendJson(res, 200, { ok: true, taskId: task.taskId, assignedAccountId: account.id });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/cancel") {
      const body = await readBody(req);
      const raw = loadState().tasks[body.taskId];
      if (!raw) return sendJson(res, 404, { ok: false, error: "Task not found" });
      if (raw.runnerPid) {
        try { process.kill(raw.runnerPid, "SIGTERM"); } catch {}
      }
      updateTask(body.taskId, { status: "cancelled", error: "Cancelled from dashboard", completedAt: new Date().toISOString() });
      if (raw.assignedAccountId) setAccountState(raw.assignedAccountId, { status: "idle" });
      sendJson(res, 200, { ok: true });
      return;
    }
    sendJson(res, 404, { ok: false, error: "Not found" });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Nomsod Gemini Workers Dashboard listening at http://${HOST}:${PORT}`);
});

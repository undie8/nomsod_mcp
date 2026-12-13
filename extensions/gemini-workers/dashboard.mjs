#!/usr/bin/env node
/**
 * Nomsod Gemini Web Workers — Chat-First Mission Control Dashboard (Zero external deps).
 * Runs on 0.0.0.0:8771 (loopback allowed directly; Tailscale requires X-Workers-Token).
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkGeminiUsage, killPidTree, launchProfileBrowser } from "./cdp-driver.mjs";
import {
  acquireAccountForThread,
  appendThreadMessage,
  buildSharedWorkerPrompt,
  buildThreadHandoffContext,
  collectThreadHandoffAttachments,
  countRunningTasks,
  createTask,
  createThread,
  deleteAllArchivedThreads,
  deleteThread,
  exportAccountRegistry,
  exportThreadsSnapshot,
  getAccount,
  getLatestTaskEvent,
  getLocalNodeName,
  getLogsDir,
  getMaxConcurrentWorkers,
  getOrCreateDashboardToken,
  getPoolBoard,
  getProfilesBaseDir,
  getTaskRaw,
  getThreadMeta,
  getThreadWithLiveEvents,
  getUploadsDir,
  getWorkerHealthReport,
  isAccountLocallyEligible,
  isChatOnlyAccount as isChatOnlyAccountRecord,
  listAccounts,
  listRunningAccountsForProfileDir,
  listRunningRemoteTasks,
  mergeAccountRegistry,
  mergeThreadsSnapshot,
  normalizeThinkingEffort,
  pickAvailableAccount,
  reconcileStaleTasks,
  recordAccountUsage,
  canonicalProfileDir,
  sanitizeId,
  sanitizeSessionId,
  sanitizeWorkerStartUrl,
  setAccountState,
  updateTask,
  updateThreadMeta,
  upsertAccount,
} from "./store.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const RUNTIME_VERSION = (() => {
  try {
    return fs.readFileSync(path.resolve(__dirname, "../../VERSION"), "utf8").trim();
  } catch {
    return "";
  }
})();
const RUNNER_PATH = path.join(__dirname, "runner.mjs");
const PORT = Number(process.env.NOMSOD_WORKERS_DASHBOARD_PORT || process.env.NOMSOD_WORKERS_UI_PORT || 8771);
const HOST = process.env.NOMSOD_WORKERS_DASHBOARD_HOST || "0.0.0.0";
const SHARED_TOKEN = getOrCreateDashboardToken();
const inFlightNudges = new Set();
const peerDirectory = new Map(); // hostNode -> { baseUrl, hostNode, online, lastSeenAt }
const remoteTaskMap = new Map(); // localTaskId -> { peerBaseUrl, peerNode, remoteTaskId }

function getOnlinePeerNodesSet() {
  const out = new Set();
  for (const [hostNode, info] of peerDirectory.entries()) {
    if (info?.online) out.add(hostNode);
  }
  return out;
}

function isRemoteNodeStateEligible(ns, nowMs = Date.now()) {
  if (!ns || typeof ns !== "object") return false;
  let status = ns.status;
  if (status === "cooldown" && ns.cooldownUntil && Date.parse(ns.cooldownUntil) <= nowMs) {
    status = "idle";
  }
  if (status !== "idle" && status !== "busy") return false;
  if (typeof ns.currentUsedPct === "number" && ns.currentUsedPct >= 95) return false;
  if (typeof ns.weeklyUsedPct === "number" && ns.weeklyUsedPct >= 98) return false;
  return true;
}

function findOnlineRemotePeersForAccount(acc, nowMs = Date.now()) {
  const localNode = getLocalNodeName();
  const candidates = [];
  for (const [peerNode, peerInfo] of peerDirectory.entries()) {
    if (!peerInfo?.online || peerNode === localNode) continue;
    const ns = acc?.nodeStates?.[peerNode];
    if (!isRemoteNodeStateEligible(ns, nowMs)) continue;
    candidates.push({
      account: acc,
      peerNode,
      peerBaseUrl: peerInfo.baseUrl,
      isBusy: ns.status === "busy",
      currentUsedPct: typeof ns.currentUsedPct === "number" ? ns.currentUsedPct : 50,
      weeklyUsedPct: typeof ns.weeklyUsedPct === "number" ? ns.weeklyUsedPct : 50,
      lastUsedAtMs: ns.lastUsedAt ? Date.parse(ns.lastUsedAt) || 0 : 0,
    });
  }
  candidates.sort((a, b) => {
    if (a.isBusy !== b.isBusy) return a.isBusy ? 1 : -1;
    if (a.currentUsedPct !== b.currentUsedPct) return a.currentUsedPct - b.currentUsedPct;
    if (a.weeklyUsedPct !== b.weeklyUsedPct) return a.weeklyUsedPct - b.weeklyUsedPct;
    return a.lastUsedAtMs - b.lastUsedAtMs;
  });
  return candidates;
}

function listClusterRemoteCandidates(excludeAccountIds = [], nowMs = Date.now(), mode = "work") {
  const excluded = new Set((excludeAccountIds || []).filter(Boolean).map((x) => sanitizeId(x)));
  const requireMcp = mode !== "chat";
  const all = [];
  for (const acc of listAccounts()) {
    if (excluded.has(acc.id)) continue;
    if (requireMcp && isChatOnlyAccountRecord(acc)) continue;
    const peers = findOnlineRemotePeersForAccount(acc, nowMs);
    if (peers.length) all.push(peers[0]);
  }
  all.sort((a, b) => {
    if (mode === "chat") {
      const aChatOnly = isChatOnlyAccountRecord(a.account) ? 0 : 1;
      const bChatOnly = isChatOnlyAccountRecord(b.account) ? 0 : 1;
      if (aChatOnly !== bChatOnly) return aChatOnly - bChatOnly;
    }
    if (a.currentUsedPct !== b.currentUsedPct) return a.currentUsedPct - b.currentUsedPct;
    if (a.weeklyUsedPct !== b.weeklyUsedPct) return a.weeklyUsedPct - b.weeklyUsedPct;
    return a.lastUsedAtMs - b.lastUsedAtMs;
  });
  return all;
}

async function dispatchToRemotePeer({
  peerBaseUrl,
  peerNode,
  accountId,
  prompt,
  dispatchedPrompt,
  handoffContext = "",
  mode = "work",
  selectedModel = null,
  thinkingEffort = null,
  resumeTabUrl = null,
  nomsodSessionId = null,
  title = "",
  attachmentPaths = [],
}) {
  const encodedAttachments = [];
  for (const absPath of attachmentPaths || []) {
    try {
      const stat = fs.statSync(absPath);
      if (stat.size <= 15 * 1024 * 1024) {
        encodedAttachments.push({
          name: path.basename(absPath),
          dataBase64: fs.readFileSync(absPath).toString("base64"),
        });
      }
    } catch {
      // ignore unreadable attachment
    }
  }
  const res = await fetch(`${peerBaseUrl}/api/cluster/execute`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-workers-token": SHARED_TOKEN,
    },
    body: JSON.stringify({
      accountId,
      prompt,
      dispatchedPrompt,
      handoffContext,
      mode,
      selectedModel,
      thinkingEffort,
      resumeTabUrl,
      nomsodSessionId,
      title,
      attachments: encodedAttachments,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || !data?.ok || !data.remoteTaskId) {
    const err = new Error(data?.error || `Remote execute on ${peerNode} failed (HTTP ${res.status})`);
    err.statusCode = res.status >= 400 ? res.status : 502;
    throw err;
  }
  return data;
}

function startRemoteTaskPolling({ localTaskId, peerBaseUrl, peerNode, remoteTaskId }) {
  remoteTaskMap.set(localTaskId, { peerBaseUrl, peerNode, remoteTaskId });
  let lastMirroredEventId = 0;
  let consecutiveErrors = 0;
  let doneWhileChromeAliveTicks = 0;
  const startedAt = Date.now();
  const maxPollMs = 10 * 60_000;

  const tick = async () => {
    const local = getTaskRaw(localTaskId);
    if (!local || local.status !== "running") {
      remoteTaskMap.delete(localTaskId);
      return;
    }
    if (Date.now() - startedAt > maxPollMs) {
      remoteTaskMap.delete(localTaskId);
      updateTask(
        localTaskId,
        {
          status: "failed",
          error: `Remote task on ${peerNode} timed out after 10 minutes`,
          completedAt: new Date().toISOString(),
        },
        `Remote task on ${peerNode} timed out`
      );
      return;
    }
    try {
      const res = await fetch(`${peerBaseUrl}/api/cluster/tasks/${encodeURIComponent(remoteTaskId)}`, {
        headers: { "x-workers-token": SHARED_TOKEN },
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!data?.ok || !data.task) throw new Error(data?.error || "Invalid remote task payload");
      consecutiveErrors = 0;
      const rt = data.task;
      if (data.latestEvent && data.latestEvent.eventId > lastMirroredEventId) {
        lastMirroredEventId = data.latestEvent.eventId;
        updateTask(localTaskId, {}, `[${peerNode}] ${data.latestEvent.message}`);
      }
      if (rt.status !== "running") {
        // Wait for remote runner to finish capturing inline generated images after worker_task_report (chromePid becomes null)
        if (rt.status === "done" && rt.chromePid && doneWhileChromeAliveTicks < 10) {
          doneWhileChromeAliveTicks += 1;
          setTimeout(tick, 1800);
          return;
        }
        remoteTaskMap.delete(localTaskId);
        // Mirror any inline generated images from peer's /api/uploads/ so local dashboard renders them offline
        const summaryText = String(rt.resultSummary || "");
        const imgRefs = summaryText.match(/\/api\/uploads\/([a-zA-Z0-9._-]+)/g) || [];
        for (const ref of imgRefs) {
          const fname = path.basename(ref);
          const localDst = path.join(getUploadsDir(), fname);
          if (!fs.existsSync(localDst)) {
            try {
              const imgRes = await fetch(`${peerBaseUrl}/api/uploads/${encodeURIComponent(fname)}`, {
                headers: { "x-workers-token": SHARED_TOKEN },
                signal: AbortSignal.timeout(15_000),
              });
              if (imgRes.ok) {
                const ab = await imgRes.arrayBuffer();
                fs.writeFileSync(localDst, Buffer.from(ab));
              }
            } catch {
              // fallback: GET /api/uploads/:name will also proxy from peer on demand
            }
          }
        }
        updateTask(
          localTaskId,
          {
            status: rt.status,
            resultSummary: summaryText,
            resultSource: `remote:${peerNode}`,
            artifactPaths: Array.isArray(rt.artifactPaths) ? rt.artifactPaths : [],
            tabUrl: rt.tabUrl || null,
            error: rt.error || null,
            completedAt: rt.completedAt || new Date().toISOString(),
          },
          `[${peerNode}] finished with status ${rt.status}`
        );
        void syncClusterRegistryWithPeers();
        return;
      }
    } catch (err) {
      consecutiveErrors += 1;
      if (consecutiveErrors >= 12) {
        remoteTaskMap.delete(localTaskId);
        updateTask(
          localTaskId,
          {
            status: "failed",
            error: `Lost contact with peer ${peerNode}: ${err instanceof Error ? err.message : String(err)}`,
            completedAt: new Date().toISOString(),
          },
          `Lost contact with peer ${peerNode}`
        );
        return;
      }
    }
    const timer = setTimeout(() => void tick(), 2_000);
    timer.unref();
  };

  const first = setTimeout(() => void tick(), 1_500);
  first.unref();
}

function hasValidWorkersToken(req) {
  const provided = String(req.headers["x-workers-token"] || "").trim();
  if (!provided || provided.length !== SHARED_TOKEN.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(provided, "utf8"), Buffer.from(SHARED_TOKEN, "utf8"));
  } catch {
    return false;
  }
}

function isSafeOriginForMutation(req) {
  const sfs = String(req.headers["sec-fetch-site"] || "").toLowerCase();
  if (sfs === "cross-site") return false;
  // Authenticated reverse proxy (e.g. Nomsod MCP /workers) already validates public CSRF and injects x-workers-token
  if (hasValidWorkersToken(req)) return true;
  const origin = String(req.headers.origin || "").trim();
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    const host = parsed.hostname.toLowerCase();
    const reqHost = String(req.headers.host || "").split(":")[0].toLowerCase();
    const fwdHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim().split(":")[0].toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === reqHost || (Boolean(fwdHost) && host === fwdHost);
  } catch {
    return false;
  }
}

const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
};

function normalizeRemoteIp(addr) {
  return String(addr || "").replace(/^::ffff:/, "");
}

function isLoopback(ip) {
  return ip === "127.0.0.1" || ip === "::1" || ip === "localhost";
}

function isTailscaleCgnat(ip) {
  const m = ip.match(/^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const second = Number(m[1]);
  return second >= 64 && second <= 127;
}

function isAuthorizedRequest(req) {
  const ip = normalizeRemoteIp(req.socket?.remoteAddress);
  if (isLoopback(ip)) return true;
  if (!isTailscaleCgnat(ip)) return false;
  return hasValidWorkersToken(req);
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

async function readBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error(`Payload too large (max ${Math.round(maxBytes / (1024 * 1024))} MB)`);
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function assertConcurrencyCapacity() {
  const max = getMaxConcurrentWorkers();
  const running = countRunningTasks();
  if (running >= max) {
    const err = new Error(
      `ถึงขีดจำกัด Worker พร้อมกันแล้ว (${running}/${max}) — กรุณารอให้งานที่รันอยู่เสร็จก่อน หรือปรับ GEMINI_MAX_CONCURRENT_WORKERS`
    );
    err.statusCode = 429;
    throw err;
  }
}

function buildWorkerPrompt({ taskId, prompt, handoffContext = "", nomsodSessionId = null, mode = "work" }) {
  return buildSharedWorkerPrompt({
    taskId,
    prompt,
    handoffContext,
    nomsodSessionId,
    mode,
    targetNode: getLocalNodeName(),
  });
}

function buildCompactHandoffPrompt({ taskId }) {
  return [
    `[NOMSOD_WORKER_TASK:${taskId}]`,
    "The user is switching this conversation to a new worker account in the same chat room.",
    "Produce a crisp, lossless COMPACT HANDOFF SUMMARY of our entire conversation so far so the next account can continue seamlessly without losing any important detail.",
    "Include:",
    "1. Main Goal & Current Status",
    "2. Verified Facts, Decisions, Numbers, Paths, URLs, and Code/Config details",
    "3. Open Questions or Exact Next Steps",
    "Keep it structured in clear Markdown.",
    `Report the summary by calling upstream MCP "gemini-workers" tool "worker_task_report" with { taskId: "${taskId}", status: "done", resultSummary: "<your handoff summary>" }.`,
  ].join("\n");
}

function spawnRunnerForTask(taskId) {
  const child = spawn(process.execPath, [RUNNER_PATH, taskId], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  updateTask(taskId, { runnerPid: child.pid || null });
  return child.pid || null;
}

const HTML = `<!doctype html>
<html lang="th">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Nomsod Gemini Workers</title>
  <link id="appFavicon" rel="icon" type="image/png" href="/api/nomsod-icon.png" />
  <style>
    :root {
      color-scheme: light dark;
      --bg: #fafafa;
      --sidebar: #ffffff;
      --surface: #ffffff;
      --subtle: #f4f4f5;
      --hover: #f4f4f5;
      --border: #e4e4e7;
      --border-strong: #d4d4d8;
      --text: #09090b;
      --text-2: #52525b;
      --text-3: #71717a;
      --ok: #16a34a;
      --warn: #d97706;
      --err: #dc2626;
      --done-bg: #f0fdf4;
      --done-border: #bbf7d0;
      --done-fg: #15803d;
      --inv-bg: #18181b;
      --inv-fg: #fafafa;
      --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #09090b;
        --sidebar: #0e0e11;
        --surface: #111113;
        --subtle: #18181b;
        --hover: #18181b;
        --border: #27272a;
        --border-strong: #3f3f46;
        --text: #fafafa;
        --text-2: #a1a1aa;
        --text-3: #71717a;
        --ok: #22c55e;
        --warn: #f59e0b;
        --err: #f87171;
        --done-bg: #0b2417;
        --done-border: #194d33;
        --done-fg: #86efac;
        --inv-bg: #fafafa;
        --inv-fg: #09090b;
      }
    }
    * { box-sizing: border-box; }
    html, body {
      height: 100%; margin: 0; background: var(--bg); color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 13px; line-height: 1.45; -webkit-font-smoothing: antialiased;
    }
    .app { display: flex; height: 100vh; overflow: hidden; }

    /* Sidebar */
    .sidebar {
      width: 264px; flex-shrink: 0; background: var(--sidebar); border-right: 1px solid var(--border);
      display: flex; flex-direction: column; height: 100%;
    }
    .side-header {
      padding: 12px; border-bottom: 1px solid var(--border); display: flex; flex-direction: column; gap: 10px;
    }
    .brand { display: flex; align-items: center; gap: 8px; }
    .logo {
      width: 30px; height: 30px; border-radius: 7px; background: var(--subtle);
      border: 1px solid var(--border);
      display: flex; align-items: center; justify-content: center; flex-shrink: 0; overflow: hidden;
    }
    .logo img { width: 22px; height: 22px; object-fit: contain; display: block; }
    .brand-title { font-weight: 600; font-size: 13.5px; letter-spacing: -0.01em; }
    .brand-sub { font-size: 11px; color: var(--text-3); font-family: var(--mono); }
    .btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      padding: 5px 10px; border-radius: 6px; border: 1px solid var(--border);
      background: var(--surface); color: var(--text); font-size: 12px; font-weight: 500;
      cursor: pointer; line-height: 1.2; transition: background .12s ease, border-color .12s ease;
    }
    .btn:hover { background: var(--hover); border-color: var(--border-strong); }
    .btn.primary { background: var(--inv-bg); border-color: var(--inv-bg); color: var(--inv-fg); }
    .btn.primary:hover { opacity: .88; background: var(--inv-bg); border-color: var(--inv-bg); }
    .btn.ghost { background: transparent; border-color: transparent; color: var(--text-2); }
    .btn.ghost:hover { background: var(--subtle); color: var(--text); border-color: transparent; }
    .btn.sm { padding: 4px 8px; font-size: 11.5px; }
    .btn.icon-btn { width: 30px; height: 30px; padding: 0; flex-shrink: 0; }
    .btn.icon-btn.sm { width: 26px; height: 26px; }
    .btn:disabled { opacity: .45; cursor: not-allowed; }
    .mode-toggle {
      display: inline-flex; align-items: center; background: var(--bg);
      border: 1px solid var(--border); border-radius: 6px; padding: 2px; gap: 2px; flex-shrink: 0;
    }
    .mode-btn {
      background: transparent; border: none; color: var(--text-3);
      padding: 3px 8px; border-radius: 4px; font-size: 11.5px; font-weight: 500;
      cursor: pointer; line-height: 1.2; transition: background .12s, color .12s;
    }
    .mode-btn:hover { color: var(--text); }
    .mode-btn.active { background: var(--inv-bg); color: var(--inv-fg); }

    .thread-list { flex: 1; overflow-y: auto; padding: 8px; display: flex; flex-direction: column; gap: 3px; }
    .thread-item {
      display: flex; align-items: center; gap: 8px; padding: 7px 9px; border-radius: 6px;
      cursor: pointer; border: 1px solid transparent; transition: background .12s;
    }
    .thread-item:hover { background: var(--hover); }
    .thread-item.active { background: var(--subtle); border-color: var(--border-strong); }
    .thread-body { flex: 1; min-width: 0; }
    .thread-title { font-size: 12.5px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .thread-meta { font-size: 11px; color: var(--text-3); font-family: var(--mono); display: flex; align-items: center; gap: 5px; margin-top: 2px; }
    .dot { width: 6px; height: 6px; border-radius: 999px; background: var(--text-3); flex-shrink: 0; }
    .dot.running { background: var(--text); box-shadow: 0 0 0 3px rgba(161,161,170,.25); animation: pulse 1.3s infinite; }
    .dot.idle { background: var(--ok); }
    .dot.warn { background: var(--warn); }
    .dot.err { background: var(--err); }
    @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: .3; } }
    .thread-actions {
      display: flex; align-items: center; gap: 1px; flex-shrink: 0;
    }
    .th-act-btn {
      background: transparent; border: none; color: var(--text-3); padding: 4px; border-radius: 5px;
      cursor: pointer; opacity: 0; display: inline-flex; align-items: center; justify-content: center;
      transition: opacity .12s, color .12s, background .12s;
    }
    .thread-item:hover .th-act-btn, .thread-item:focus-within .th-act-btn { opacity: 1; }
    .th-act-btn.pinned { opacity: 1; color: var(--text); }
    .th-act-btn:hover { color: var(--text); background: var(--subtle); }
    .th-act-btn.del:hover { color: var(--err); background: var(--subtle); }
    .archive-section {
      margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--border);
    }
    .archive-toggle {
      width: 100%; background: transparent; border: none; color: var(--text-3);
      display: flex; align-items: center; justify-content: space-between; gap: 6px;
      padding: 6px 8px; border-radius: 6px; cursor: pointer; font-size: 11.5px; font-weight: 500;
      transition: background .12s, color .12s;
    }
    .archive-toggle:hover { background: var(--hover); color: var(--text); }
    .archive-toggle-left { display: flex; align-items: center; gap: 6px; }
    .archive-bar {
      display: flex; align-items: center; justify-content: space-between;
      padding: 4px 8px 6px; font-size: 11px; color: var(--text-3);
    }
    .archive-clear-btn {
      background: transparent; border: 1px solid var(--border); color: var(--err);
      border-radius: 5px; padding: 2px 7px; font-size: 11px; cursor: pointer;
      transition: background .12s, border-color .12s;
    }
    .archive-clear-btn:hover { background: var(--subtle); border-color: var(--err); }
    .thread-item.archived { opacity: .78; }
    .thread-item.archived:hover { opacity: 1; }

    .side-footer {
      border-top: 1px solid var(--border); padding: 8px 10px; display: flex; flex-direction: column; gap: 4px;
      background: var(--bg);
    }
    .side-footer-hdr {
      display: flex; align-items: center; justify-content: space-between; gap: 6px;
      padding: 0 4px 4px; border-bottom: 1px solid var(--border); margin-bottom: 2px;
    }
    .side-footer-title {
      font-size: 10.5px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; color: var(--text-3);
    }
    .side-footer-list { display: flex; flex-direction: column; gap: 2px; }
    .mini-acc {
      display: flex; align-items: center; justify-content: space-between; font-size: 11.5px;
      padding: 4px 6px; border-radius: 5px; cursor: pointer;
    }
    .mini-acc:hover { background: var(--subtle); }
    .mini-acc-left { display: flex; align-items: center; gap: 7px; min-width: 0; }
    .mini-acc-name { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--text-2); }
    .mini-pct { font-family: var(--mono); font-size: 11px; color: var(--text-3); }

    /* Main Workspace */
    .main { flex: 1; display: flex; flex-direction: column; min-width: 0; height: 100%; }
    .topbar {
      height: 44px; flex-shrink: 0; border-bottom: 1px solid var(--border); background: var(--bg);
      padding: 0 14px; display: flex; align-items: center; justify-content: space-between; gap: 8px;
    }
    .tabs { display: flex; align-items: center; gap: 2px; background: var(--subtle); padding: 2px; border-radius: 7px; }
    .tab {
      background: transparent; border: 0; border-radius: 5px; padding: 4px 10px;
      font-size: 12px; color: var(--text-2); font-weight: 500; cursor: pointer;
    }
    .tab:hover { color: var(--text); }
    .tab.active { background: var(--surface); color: var(--text); box-shadow: 0 1px 2px rgba(0,0,0,0.08); }
    .top-right { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }

    /* Chat View */
    .chat-view { flex: 1; display: flex; flex-direction: column; min-height: 0; }
    .chat-subbar {
      padding: 8px 18px; border-bottom: 1px solid var(--border); background: var(--surface);
      display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
    }
    .chat-room-title { font-weight: 600; font-size: 13px; }
    .pill {
      display: inline-flex; align-items: center; gap: 4px; padding: 1px 7px; border-radius: 4px;
      font-size: 10.5px; font-weight: 500; font-family: var(--mono);
      border: 1px solid var(--border); background: var(--subtle); color: var(--text-2);
    }
    .pill.idle, .pill.done { background: var(--done-bg); border-color: var(--done-border); color: var(--done-fg); }
    .pill.busy, .pill.running { border-color: var(--border-strong); color: var(--text); }
    .pill.cooldown, .pill.blocked { border-color: var(--warn); color: var(--warn); background: transparent; }
    .pill.needs_auth, .pill.failed { border-color: var(--err); color: var(--err); background: transparent; }
    .pill.cancelled { color: var(--text-3); }
    .pill.role { color: var(--text-3); }
    .pill.role-working { border-color: var(--border-strong); color: var(--text); }
    .pill.role-controller { border-color: var(--warn); color: var(--warn); background: transparent; }
    .pill.sticky { color: var(--text-2); }
    .thread-section-hdr {
      font-size: 10.5px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em;
      color: var(--text-3); padding: 10px 8px 4px; display: flex; align-items: center; justify-content: space-between;
    }

    .messages {
      flex: 1; overflow-y: auto; padding: 18px 20px; display: flex; flex-direction: column; gap: 14px;
      max-width: 900px; width: 100%; margin: 0 auto;
    }
    .load-more-bar {
      align-self: center; margin-bottom: 4px;
    }
    .empty-state {
      margin: auto; text-align: center; max-width: 460px; color: var(--text-2);
      display: flex; flex-direction: column; align-items: center; gap: 8px;
    }
    .empty-state h2 { margin: 0; color: var(--text); font-size: 15px; font-weight: 600; }
    .msg-row { display: flex; flex-direction: column; max-width: 84%; }
    .msg-row.user { align-self: flex-end; align-items: flex-end; }
    .msg-row.assistant { align-self: flex-start; align-items: flex-start; width: 100%; max-width: 88%; }
    .msg-row.system { align-self: center; max-width: 92%; }
    .bubble {
      padding: 10px 13px; border-radius: 8px; font-size: 13px; line-height: 1.55;
      word-break: break-word;
    }
    .msg-row.user .bubble {
      background: var(--inv-bg); color: var(--inv-fg); white-space: pre-wrap;
      padding: 9px 13px; font-size: 13.5px; line-height: 1.5;
    }
    .msg-row.assistant .bubble {
      background: var(--surface); border: 1px solid var(--border); color: var(--text); width: 100%;
      padding: 14px 18px; font-size: 14px; line-height: 1.68; overflow-wrap: anywhere;
    }
    .msg-row.system .bubble {
      background: var(--surface); border: 1px solid var(--warn); color: var(--warn);
      font-size: 11.5px; padding: 4px 10px; border-radius: 999px;
    }
    .msg-attachments {
      display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 6px;
    }
    .att-thumb {
      max-width: 220px; max-height: 160px; border-radius: 6px; border: 1px solid var(--border);
      display: block; object-fit: cover; cursor: pointer;
    }
    .att-file-chip {
      display: inline-flex; align-items: center; gap: 5px; padding: 3px 8px; border-radius: 5px;
      background: var(--subtle); border: 1px solid var(--border); color: var(--text);
      font-size: 11.5px; font-family: var(--mono); text-decoration: none;
    }
    .msg-meta {
      margin-top: 4px; font-size: 11px; color: var(--text-3); font-family: var(--mono);
      display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
    }
    .artifact-chip {
      display: inline-block; background: var(--subtle); border: 1px solid var(--border); color: var(--text-2);
      padding: 1px 6px; border-radius: 4px; font-family: var(--mono); font-size: 10.5px;
    }
    .bubble pre {
      background: var(--bg); border: 1px solid var(--border); border-radius: 6px; padding: 10px;
      overflow-x: auto; font-size: 12px; font-family: var(--mono); margin: 8px 0;
    }
    .bubble code {
      background: var(--subtle); border: 1px solid var(--border); padding: 0px 4px; border-radius: 4px;
      font-family: var(--mono); font-size: 12px;
    }
    .bubble pre code { background: transparent; border: none; padding: 0; }
    .bubble > :first-child { margin-top: 0; }
    .bubble > :last-child { margin-bottom: 0; }
    .bubble h1 {
      font-size: 20px; font-weight: 700; line-height: 1.35; margin: 18px 0 10px;
      padding-bottom: 5px; border-bottom: 1px solid var(--border); letter-spacing: -0.01em;
    }
    .bubble h2 { font-size: 17px; font-weight: 700; line-height: 1.38; margin: 16px 0 8px; letter-spacing: -0.005em; }
    .bubble h3 { font-size: 15px; font-weight: 700; line-height: 1.42; margin: 13px 0 6px; }
    .bubble h4 { font-size: 14px; font-weight: 700; line-height: 1.45; margin: 11px 0 4px; }
    .bubble h5, .bubble h6 { font-size: 13px; font-weight: 600; line-height: 1.45; margin: 9px 0 4px; color: var(--text-2); }
    .bubble p { margin: 0 0 10px; }
    .bubble p:last-child { margin-bottom: 0; }
    .bubble strong, .bubble b { font-weight: 700; }
    .bubble em, .bubble i { font-style: italic; }
    .bubble del, .bubble s { text-decoration: line-through; opacity: 0.78; }
    .bubble u { text-decoration: underline; text-underline-offset: 2px; }
    .bubble sup, .bubble sub { font-size: 0.76em; line-height: 0; position: relative; vertical-align: baseline; }
    .bubble sup { top: -0.45em; }
    .bubble sub { bottom: -0.22em; }
    .bubble hr { border: none; border-top: 1px solid var(--border); margin: 14px 0; }
    .bubble ul, .bubble ol { margin: 6px 0 11px; padding-left: 24px; }
    .bubble ul { list-style-type: disc; }
    .bubble ol { list-style-type: decimal; }
    .bubble ul ul, .bubble ol ul { list-style-type: circle; margin: 4px 0; padding-left: 22px; }
    .bubble ul ul ul, .bubble ol ul ul, .bubble ul ol ul, .bubble ol ol ul { list-style-type: square; }
    .bubble ol ol, .bubble ul ol { list-style-type: lower-alpha; margin: 4px 0; padding-left: 22px; }
    .bubble ol ol ol { list-style-type: lower-roman; }
    .bubble li { margin: 5px 0; padding-left: 3px; line-height: 1.72; }
    .bubble > ol > li, .bubble > ul > li { margin: 8px 0; }
    .bubble li li { margin: 3px 0; }
    .bubble li::marker { color: var(--text-2); font-variant-numeric: tabular-nums; }
    .bubble li > ul, .bubble li > ol { margin-top: 4px; margin-bottom: 2px; }
    .bubble .li-gap { display: block; height: 6px; }
    .bubble blockquote {
      margin: 10px 0; padding: 7px 14px; border-left: 3px solid var(--border-strong);
      background: var(--subtle); border-radius: 0 6px 6px 0; color: var(--text-2);
    }
    .bubble blockquote > :first-child { margin-top: 0; }
    .bubble blockquote > :last-child { margin-bottom: 0; }
    .bubble .code-wrap {
      margin: 10px 0; border: 1px solid var(--border); border-radius: 7px; overflow: hidden; background: var(--bg);
    }
    .bubble .code-lang {
      display: block; font-size: 11px; font-family: var(--mono); color: var(--text-3);
      background: var(--subtle); padding: 3px 10px; border-bottom: 1px solid var(--border);
    }
    .bubble .code-wrap pre { margin: 0; border: none; border-radius: 0; }
    .bubble .table-wrap { overflow-x: auto; margin: 10px 0; }
    .bubble table { border-collapse: collapse; width: 100%; font-size: 13px; }
    .bubble th, .bubble td { border: 1px solid var(--border); padding: 6px 10px; text-align: left; vertical-align: top; }
    .bubble th { background: var(--subtle); font-weight: 700; }
    .bubble math {
      font-family: "Cambria Math", "STIX Two Math", "Latin Modern Math", "Noto Sans Math", math, serif;
      font-size: 1.08em;
    }
    .bubble math mtext { font-family: inherit; font-size: 0.92em; }
    .bubble math mfrac { padding: 0 0.08em; }
    .bubble .math-block-wrap {
      overflow-x: auto; margin: 12px 0; padding: 8px 12px; text-align: center;
      background: var(--subtle); border-radius: 7px;
    }
    .bubble .math-block-wrap math { font-size: 1.2em; }
    .bubble a { color: inherit; text-decoration: underline; text-underline-offset: 2px; }
    .bubble img.inline-gen-img {
      display: block; max-width: min(100%, 440px); max-height: 440px;
      border-radius: 10px; border: 1px solid var(--border); margin: 8px 0;
      object-fit: contain; cursor: pointer; background: var(--subtle);
    }
    .chip-row {
      display: flex; flex-wrap: wrap; gap: 6px; margin: 10px 0 4px;
    }
    .reply-chip {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 6px 12px; border-radius: 999px;
      background: var(--subtle); border: 1px solid var(--border-strong); color: var(--text);
      font-size: 12px; font-family: inherit; cursor: pointer;
      transition: background 0.15s, border-color 0.15s, transform 0.1s;
    }
    .reply-chip:hover { background: var(--hover); border-color: var(--text-2); }
    .reply-chip:active { transform: scale(0.98); }
    .running-box { display: flex; align-items: center; gap: 10px; color: var(--text-2); font-size: 12.5px; }
    .spinner {
      width: 14px; height: 14px; border: 2px solid var(--border-strong); border-top-color: var(--text);
      border-radius: 50%; animation: spin .8s linear infinite; flex-shrink: 0;
    }
    @keyframes spin { to { transform: rotate(360deg); } }

    .composer-wrap {
      border-top: 1px solid var(--border); background: var(--bg); padding: 12px 18px;
    }
    .composer {
      max-width: 900px; margin: 0 auto; background: var(--surface); border: 1px solid var(--border);
      border-radius: 8px; padding: 8px 10px; display: flex; flex-direction: column; gap: 8px;
    }
    .composer.dragover { border-color: var(--text); background: var(--subtle); }
    .composer:focus-within { border-color: var(--border-strong); }
    .pending-files { display: flex; flex-wrap: wrap; gap: 6px; }
    .pending-chip {
      display: inline-flex; align-items: center; gap: 6px; padding: 3px 7px; border-radius: 6px;
      background: var(--subtle); border: 1px solid var(--border); font-size: 11.5px;
    }
    .pending-chip img { width: 22px; height: 22px; object-fit: cover; border-radius: 3px; }
    .pending-chip button {
      background: transparent; border: none; color: var(--text-3); cursor: pointer; padding: 0 2px; font-size: 13px;
    }
    .pending-chip button:hover { color: var(--err); }
    .composer textarea {
      width: 100%; background: transparent; border: none; color: var(--text); resize: none;
      font-family: inherit; font-size: 13px; outline: none; min-height: 40px; max-height: 180px;
    }
    .composer-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: nowrap; }
    .composer-tools { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; flex: 1; }
    select {
      background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 6px;
      padding: 4px 8px; font-size: 11.5px; outline: none; max-width: 185px;
    }

    /* Pool View */
    .pool-view { flex: 1; overflow-y: auto; padding: 16px 20px; display: none; }
    .pool-inner { max-width: 980px; margin: 0 auto; }
    .section-title {
      font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em;
      color: var(--text-3); margin: 0 0 10px; display: flex; align-items: center; justify-content: space-between;
    }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(290px, 1fr)); gap: 10px; margin-bottom: 20px; }
    .card {
      background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 12px 14px;
      display: flex; flex-direction: column; gap: 10px;
    }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .email { font-weight: 600; font-size: 13px; word-break: break-all; }
    .meta { font-size: 11px; color: var(--text-3); font-family: var(--mono); }
    .meter-block { display: flex; flex-direction: column; gap: 4px; }
    .bar { height: 5px; border-radius: 999px; background: var(--subtle); overflow: hidden; }
    .bar-fill { height: 100%; border-radius: 999px; background: var(--text); transition: width .3s; }
    .bar-fill.warn { background: var(--warn); }
    .bar-fill.err { background: var(--err); }
    .countdown { font-size: 11px; color: var(--text-3); font-family: var(--mono); }
    .card-actions { display: flex; gap: 6px; flex-wrap: wrap; padding-top: 6px; border-top: 1px solid var(--border); }
    .task-list { display: flex; flex-direction: column; gap: 8px; }
    .task-item {
      background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px;
      display: flex; flex-direction: column; gap: 6px;
    }
    .summary {
      background: var(--bg); border: 1px solid var(--border); border-radius: 6px; padding: 8px 10px;
      font-size: 12px; white-space: pre-wrap; max-height: 180px; overflow: auto;
    }
    .toast {
      position: fixed; right: 16px; top: 52px;
      background: var(--inv-bg); color: var(--inv-fg); padding: 7px 12px; border-radius: 8px;
      font-size: 12px; display: none; z-index: 60; pointer-events: none;
    }
    a { color: var(--text); text-decoration: underline; text-underline-offset: 2px; }
    a:hover { opacity: .8; }
    @media (max-width: 820px) {
      .sidebar { width: 210px; }
    }
  </style>
</head>
<body>
  <div class="app">
    <aside class="sidebar">
      <div class="side-header">
        <div class="brand">
          <div class="logo">
            <img id="brandLogoImg" src="/api/nomsod-icon.png" alt="Nomsod" />
          </div>
          <div>
            <div class="brand-title">Nomsod Workers</div>
            <div class="brand-sub" id="hostInfo">Connecting...</div>
          </div>
        </div>
        <button class="btn primary" id="btnNewChat">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
          แชทใหม่
        </button>
      </div>
      <div class="thread-list" id="threadList"></div>
      <div class="side-footer">
        <div class="side-footer-hdr">
          <span class="side-footer-title">โควตาไอดี</span>
          <button class="btn sm" id="btnCheckAll" type="button" title="ตรวจสอบโควตาและโมเดลของทุกไอดี">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></svg>
            Check All Quotas
          </button>
        </div>
        <div class="side-footer-list" id="sidePoolSummary"></div>
      </div>
    </aside>

    <main class="main">
      <header class="topbar">
        <div class="tabs">
          <button class="tab active" id="tabChat">แชท (Rooms)</button>
          <button class="tab" id="tabPool">Pool &amp; โควตา</button>
        </div>
        <div class="top-right">
          <a id="backToMcp" href="/" style="display:none;text-decoration:none;"><button class="btn ghost sm" type="button">← Nomsod MCP</button></a>
          <button class="btn ghost icon-btn sm" id="btnRefresh" type="button" title="รีเฟรชข้อมูล">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></svg>
          </button>
        </div>
      </header>

      <section class="chat-view" id="chatView">
        <div class="chat-subbar" id="chatSubbar">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;">
            <span class="chat-room-title" id="roomTitle">แชทใหม่</span>
            <button class="btn ghost icon-btn sm" id="btnRenameActive" type="button" title="แก้ชื่อห้องแชท" style="display:none;width:22px;height:22px;" onclick="renameActiveThread()">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>
            </button>
            <span id="roomBadges"></span>
          </div>
          <div id="roomLinks" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;"></div>
        </div>
        <div class="messages" id="messagesList"></div>
        <div class="composer-wrap">
          <div class="composer" id="composerBox">
            <div class="pending-files" id="pendingFiles"></div>
            <textarea id="chatInput" rows="2" placeholder="พิมพ์คำสั่งให้ Gemini Worker หรือวาง/ลากรูปภาพและไฟล์เข้ามาได้เลย (Enter ส่ง, Shift+Enter ขึ้นบรรทัดใหม่)..."></textarea>
            <input type="file" id="fileInput" multiple style="display:none;" />
            <div class="composer-bar">
              <div class="composer-tools">
                <button class="btn ghost icon-btn" id="btnAttach" type="button" title="แนบไฟล์หรือรูปภาพ">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
                </button>
                <div class="mode-toggle" id="chatModeToggle" role="group" aria-label="โหมดการทำงาน">
                  <button type="button" class="mode-btn active" data-mode="work" title="โหมดงาน (Work + MCP)">งาน</button>
                  <button type="button" class="mode-btn" data-mode="chat" title="โหมดแชททั่วไป">แชท</button>
                </div>
                <select id="chatAccountSelect" title="เลือกไอดี Worker"><option value="">Auto (โควตาเหลือน้อยสุด)</option></select>
                <select id="chatModelSelect" title="โมเดลของไอดีที่เลือก (เปลี่ยนระหว่างแชทได้)"><option value="">โมเดล: ค่าเริ่มต้น</option></select>
                <select id="chatEffortSelect" title="ระดับการคิด (เฉพาะ Gemini Web โหมดแชท)" style="display:none"><option value="">การคิด: ค่าเริ่มต้น</option><option value="low">การคิด: ต่ำ (เร็ว)</option><option value="medium">การคิด: ปานกลาง (สมดุล)</option><option value="high">การคิด: สูง (ละเอียด)</option></select>
              </div>
              <button class="btn primary icon-btn" id="btnSendChat" type="button" title="ส่งข้อความ (Enter)">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
              </button>
            </div>
          </div>
        </div>
      </section>

      <section class="pool-view" id="poolView">
        <div class="pool-inner">
          <div class="section-title">
            <span>Watchdog Health &amp; Concurrency</span>
            <span id="healthSummaryCount"></span>
          </div>
          <div id="healthStrip" style="display:flex;flex-direction:column;gap:8px;margin-bottom:18px;"></div>
          <div class="section-title">
            <span>Accounts &amp; Live Quota Timers</span>
            <div style="display:flex;align-items:center;gap:10px;">
              <button class="btn sm" onclick="addEnterpriseAccount()">+ เพิ่มไอดี Enterprise / Chat-only</button>
              <button class="btn sm primary" onclick="smartLogin()">+ ล็อกอินบัญชีบนเครื่องนี้</button>
              <span id="accCount"></span>
            </div>
          </div>
          <div class="grid" id="accountsGrid"></div>
          <div class="section-title">
            <span>Recent Tasks</span>
            <span id="taskCount"></span>
          </div>
          <div class="task-list" id="tasksList"></div>
        </div>
      </section>
    </main>
  </div>
  <div class="toast" id="toast"></div>

  <script>
    const API_BASE = location.pathname.startsWith("/workers") ? "/workers" : "";
    if (API_BASE) {
      const back = document.getElementById("backToMcp");
      if (back) back.style.display = "inline-block";
      const fav = document.getElementById("appFavicon");
      if (fav) fav.href = API_BASE + "/api/nomsod-icon.png";
      const logoImg = document.getElementById("brandLogoImg");
      if (logoImg) logoImg.src = API_BASE + "/api/nomsod-icon.png";
    }
    let currentChatMode = "work";
    function isAccountChatOnly(acc) {
      return Boolean(acc && (acc.supportsMcp === false || acc.provider === "gemini_enterprise" || acc.provider === "aipass"));
    }
    function syncModeLockForSelectedAccount() {
      const workers = boardData?.accounts || [];
      const accSelVal = document.getElementById("chatAccountSelect")?.value || "";
      const targetAccId = (activeThreadMeta && loadedMessages.length > 0 && activeThreadMeta.activeAccountId) ? activeThreadMeta.activeAccountId : accSelVal;
      const targetAcc = targetAccId ? workers.find(a => a.id === targetAccId) : null;
      const lockedChatOnly = isAccountChatOnly(targetAcc);
      const workBtn = document.querySelector('#chatModeToggle .mode-btn[data-mode="work"]');
      if (workBtn) {
        workBtn.disabled = lockedChatOnly;
        workBtn.style.opacity = lockedChatOnly ? "0.4" : "";
        workBtn.title = lockedChatOnly ? "ไอดีนี้รองรับเฉพาะโหมดแชท (ไม่มี MCP)" : "โหมดงาน (Work + MCP)";
      }
      if (lockedChatOnly && currentChatMode !== "chat") {
        setChatMode("chat");
      }
      syncEffortSelectVisibility();
    }
    function syncEffortSelectVisibility() {
      const effortSel = document.getElementById("chatEffortSelect");
      if (!effortSel) return;
      const workers = boardData?.accounts || [];
      const accSelVal = document.getElementById("chatAccountSelect")?.value || "";
      const targetAccId = (activeThreadMeta && loadedMessages.length > 0 && activeThreadMeta.activeAccountId) ? activeThreadMeta.activeAccountId : accSelVal;
      const targetAcc = targetAccId ? workers.find(a => a.id === targetAccId) : null;
      const show = currentChatMode === "chat" && !isAccountChatOnly(targetAcc);
      effortSel.style.display = show ? "" : "none";
    }
    function setChatMode(mode) {
      const workBtn = document.querySelector('#chatModeToggle .mode-btn[data-mode="work"]');
      if (mode !== "chat" && workBtn && workBtn.disabled) {
        mode = "chat";
      }
      currentChatMode = mode === "chat" ? "chat" : "work";
      document.querySelectorAll("#chatModeToggle .mode-btn").forEach((btn) => {
        btn.classList.toggle("active", btn.dataset.mode === currentChatMode);
      });
      syncEffortSelectVisibility();
    }
    const PAGE_SIZE = 30;
    let boardData = null;
    let activeThreadId = null;
    let activeThreadMeta = null;
    let loadedMessages = [];
    let hasMoreOlder = false;
    let remainingOlder = 0;
    let oldestLoadedSeq = null;
    let isLoadingOlder = false;
    let userDraftingNewChat = false;
    let currentTab = "chat";
    let archiveOpen = false;
    let isSending = false;
    let refreshInFlight = false;
    let threadLoadSeq = 0;
    let pendingAttachments = [];

    // Signatures to avoid wiping DOM when nothing changed
    let lastSidebarSig = "";
    let lastPoolSig = "";
    let lastSelectSig = "";
    let lastModelSig = "";
    let lastSyncedModeThreadId = null;
    let renderedThreadId = null;
    let renderedMsgSigs = new Map();

    function showToast(msg) {
      const text = String(msg || "");
      // Silence routine status toasts so they never clutter/block the chat UI; only surface errors/warnings
      if (!/^(Error:|.*ไม่สำเร็จ|รอให้)/.test(text)) return;
      const el = document.getElementById("toast");
      el.textContent = text;
      el.style.display = "block";
      clearTimeout(el._t);
      el._t = setTimeout(() => { el.style.display = "none"; }, 3500);
    }

    function esc(s) {
      return String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
    }

    const MATH_SYM_MAP = {
      times: "×", div: "÷", cdot: "·", ast: "∗", star: "⋆", pm: "±", mp: "∓",
      oplus: "⊕", otimes: "⊗", odot: "⊙", circ: "∘", bullet: "•", degree: "°",
      le: "≤", leq: "≤", ge: "≥", geq: "≥", ne: "≠", neq: "≠", approx: "≈",
      equiv: "≡", sim: "∼", simeq: "≃", cong: "≅", propto: "∝", ll: "≪", gg: "≫",
      infty: "∞", partial: "∂", nabla: "∇", prime: "′", hbar: "ℏ", ell: "ℓ",
      angle: "∠", measuredangle: "∡", triangle: "△", square: "□", perp: "⊥", parallel: "∥",
      therefore: "∴", because: "∵", colon: ":",
      in: "∈", notin: "∉", ni: "∋", subset: "⊂", subseteq: "⊆", supset: "⊃", supseteq: "⊇",
      cup: "∪", cap: "∩", setminus: "∖", emptyset: "∅", varnothing: "∅",
      forall: "∀", exists: "∃", nexists: "∄", neg: "¬", lnot: "¬", land: "∧", lor: "∨",
      to: "→", rightarrow: "→", leftarrow: "←", leftrightarrow: "↔",
      Rightarrow: "⇒", Leftarrow: "⇐", Leftrightarrow: "⇔", mapsto: "↦", iff: "⇔", implies: "⇒",
      ldots: "…", dots: "…", cdots: "⋯", vdots: "⋮", ddots: "⋱",
      sum: "∑", prod: "∏", coprod: "∐", int: "∫", iint: "∬", iiint: "∭", oint: "∮",
      mid: "∣", lvert: "|", rvert: "|", lVert: "‖", rVert: "‖",
      lfloor: "⌊", rfloor: "⌋", lceil: "⌈", rceil: "⌉", langle: "⟨", rangle: "⟩",
      alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ϵ", varepsilon: "ε",
      zeta: "ζ", eta: "η", theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ",
      lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π", varpi: "ϖ",
      rho: "ρ", varrho: "ϱ", sigma: "σ", varsigma: "ς", tau: "τ", upsilon: "υ",
      phi: "ϕ", varphi: "φ", chi: "χ", psi: "ψ", omega: "ω",
      Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π",
      Sigma: "Σ", Upsilon: "Υ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
    };
    const MATH_BIG_OP = new Set(["sum", "prod", "coprod", "lim", "limsup", "liminf", "max", "min", "sup", "inf"]);
    const MATH_FN_SET = new Set([
      "sin", "cos", "tan", "cot", "sec", "csc", "arcsin", "arccos", "arctan",
      "sinh", "cosh", "tanh", "coth", "log", "ln", "lg", "exp", "lim", "limsup", "liminf",
      "max", "min", "sup", "inf", "arg", "deg", "det", "dim", "gcd", "lcm", "hom", "ker", "Pr", "mod", "bmod", "pmod",
    ]);
    const MATH_OP_SET = new Set(["+", "-", "=", "<", ">", "(", ")", "[", "]", "{", "}", "|", ",", ";", ":", "!", "/", "?", "×", "÷", "±", "∓", "·", "≤", "≥", "≠", "≈"]);
    const MATH_ACCENT_MAP = {
      bar: "¯", overline: "¯", hat: "^", widehat: "^", vec: "→", tilde: "~", widetilde: "~", dot: "˙", ddot: "¨",
    };

    function latexToMathInner(src, displayMode, depth) {
      if (!src || depth > 32) return "";
      const s = String(src);
      const len = s.length;
      let i = 0;

      const skipWs = () => { while (i < len && /\\s/.test(s[i])) i++; };
      const readBalanced = (openCh, closeCh) => {
        skipWs();
        if (i >= len || s[i] !== openCh) return null;
        i++;
        let d = 1;
        const start = i;
        while (i < len && d > 0) {
          if (s[i] === "\\\\" && i + 1 < len) { i += 2; continue; }
          if (s[i] === openCh) d++;
          else if (s[i] === closeCh) d--;
          i++;
        }
        return s.slice(start, d === 0 ? i - 1 : i);
      };
      const readRawArg = () => {
        skipWs();
        if (i >= len) return "";
        if (s[i] === "{") return readBalanced("{", "}") || "";
        if (s[i] === "\\\\") {
          const st = i++;
          if (i < len && /[A-Za-z]/.test(s[i])) { while (i < len && /[A-Za-z]/.test(s[i])) i++; }
          else if (i < len) { i++; }
          return s.slice(st, i);
        }
        return s[i++];
      };
      const readDelim = () => {
        skipWs();
        if (i >= len) return "";
        if (s[i] === ".") { i++; return ""; }
        if (s[i] === "\\\\") {
          i++;
          if (i < len && !/[A-Za-z]/.test(s[i])) return s[i++];
          const st = i;
          while (i < len && /[A-Za-z]/.test(s[i])) i++;
          const cmd = s.slice(st, i);
          return MATH_SYM_MAP[cmd] || cmd;
        }
        return s[i++];
      };
      const renderEnv = (env, body) => {
        const rows = [];
        let curRow = [];
        let buf = "";
        let d = 0;
        for (let k = 0; k < body.length; k++) {
          const ch = body[k];
          if (ch === "{") { d++; buf += ch; continue; }
          if (ch === "}") { d = Math.max(0, d - 1); buf += ch; continue; }
          if (d === 0 && ch === "\\\\" && body[k + 1] === "\\\\") {
            curRow.push(buf);
            rows.push(curRow);
            curRow = [];
            buf = "";
            k++;
            while (k + 1 < body.length && body[k + 1] === "[") {
              const closeIdx = body.indexOf("]", k + 1);
              if (closeIdx === -1) break;
              k = closeIdx;
            }
            continue;
          }
          if (d === 0 && ch === "&") {
            curRow.push(buf);
            buf = "";
            continue;
          }
          buf += ch;
        }
        if (buf.trim() || curRow.length) {
          curRow.push(buf);
          rows.push(curRow);
        }
        const mrows = rows
          .map((r) => "<mtr>" + r.map((c) => "<mtd>" + latexToMathInner(c.trim(), displayMode, depth + 1) + "</mtd>").join("") + "</mtr>")
          .join("");
        const tbl = "<mtable>" + mrows + "</mtable>";
        const e = env.replace(/\\*$/, "");
        if (e === "cases") return '<mrow><mo stretchy="true">{</mo>' + tbl + "</mrow>";
        if (e === "pmatrix") return '<mrow><mo stretchy="true">(</mo>' + tbl + '<mo stretchy="true">)</mo></mrow>';
        if (e === "bmatrix") return '<mrow><mo stretchy="true">[</mo>' + tbl + '<mo stretchy="true">]</mo></mrow>';
        if (e === "Bmatrix") return '<mrow><mo stretchy="true">{</mo>' + tbl + '<mo stretchy="true">}</mo></mrow>';
        if (e === "vmatrix") return '<mrow><mo stretchy="true">|</mo>' + tbl + '<mo stretchy="true">|</mo></mrow>';
        if (e === "Vmatrix") return '<mrow><mo stretchy="true">‖</mo>' + tbl + '<mo stretchy="true">‖</mo></mrow>';
        return tbl;
      };

      const nodes = [];
      let lastKind = "";
      let lastCmd = "";

      while (i < len) {
        const ch = s[i];
        if (/\\s/.test(ch)) { i++; continue; }

        if (ch === "^" || ch === "_") {
          const isSup = ch === "^";
          i++;
          const argHtml = "<mrow>" + latexToMathInner(readRawArg(), false, depth + 1) + "</mrow>";
          skipWs();
          let otherSup = null;
          let otherSub = null;
          if (i < len && ((isSup && s[i] === "_") || (!isSup && s[i] === "^"))) {
            const secondIsSup = s[i] === "^";
            i++;
            const secondHtml = "<mrow>" + latexToMathInner(readRawArg(), false, depth + 1) + "</mrow>";
            if (secondIsSup) otherSup = secondHtml;
            else otherSub = secondHtml;
          }
          const base = nodes.length ? nodes.pop() : "<mrow></mrow>";
          const sup = isSup ? argHtml : otherSup;
          const sub = isSup ? otherSub : argHtml;
          const useUnderOver = displayMode && MATH_BIG_OP.has(lastCmd);
          if (sub && sup) {
            nodes.push(useUnderOver ? ("<munderover>" + base + sub + sup + "</munderover>") : ("<msubsup>" + base + sub + sup + "</msubsup>"));
          } else if (sup) {
            nodes.push(useUnderOver ? ("<mover>" + base + sup + "</mover>") : ("<msup>" + base + sup + "</msup>"));
          } else {
            nodes.push(useUnderOver ? ("<munder>" + base + sub + "</munder>") : ("<msub>" + base + sub + "</msub>"));
          }
          lastKind = "script";
          lastCmd = "";
          continue;
        }

        if (ch === "{") {
          const inner = readBalanced("{", "}") || "";
          nodes.push("<mrow>" + latexToMathInner(inner, displayMode, depth + 1) + "</mrow>");
          lastKind = "group";
          lastCmd = "";
          continue;
        }

        if (ch === "}") { i++; continue; }

        if (ch === "\\\\") {
          i++;
          if (i >= len) break;
          const next = s[i];
          if (!/[A-Za-z]/.test(next)) {
            i++;
            if (next === ",") { nodes.push('<mspace width="0.167em"/>'); lastKind = "space"; }
            else if (next === ":") { nodes.push('<mspace width="0.222em"/>'); lastKind = "space"; }
            else if (next === ";") { nodes.push('<mspace width="0.278em"/>'); lastKind = "space"; }
            else if (next === "!") { nodes.push('<mspace width="-0.167em"/>'); lastKind = "space"; }
            else if (next === " ") { nodes.push('<mspace width="0.33em"/>'); lastKind = "space"; }
            else if (next === "\\\\") { nodes.push('<mspace linebreak="newline"/>'); lastKind = "space"; }
            else { nodes.push("<mo>" + esc(next) + "</mo>"); lastKind = "op"; }
            lastCmd = "";
            continue;
          }
          const st = i;
          while (i < len && /[A-Za-z]/.test(s[i])) i++;
          const cmd = s.slice(st, i);

          if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac" || cmd === "cfrac") {
            const num = readRawArg();
            const den = readRawArg();
            if (lastKind === "num") {
              nodes.push('<mspace width="0.08em"/>');
            }
            const fracHtml =
              "<mfrac><mrow>" + latexToMathInner(num, cmd === "dfrac" || cmd === "cfrac", depth + 1) +
              "</mrow><mrow>" + latexToMathInner(den, cmd === "dfrac" || cmd === "cfrac", depth + 1) + "</mrow></mfrac>";
            if (cmd === "dfrac" || cmd === "cfrac") nodes.push('<mstyle displaystyle="true">' + fracHtml + "</mstyle>");
            else if (cmd === "tfrac") nodes.push('<mstyle displaystyle="false">' + fracHtml + "</mstyle>");
            else nodes.push(fracHtml);
            lastKind = "frac";
            lastCmd = cmd;
            continue;
          }
          if (cmd === "binom" || cmd === "dbinom" || cmd === "tbinom") {
            const top = readRawArg();
            const bot = readRawArg();
            nodes.push(
              '<mrow><mo>(</mo><mfrac linethickness="0"><mrow>' + latexToMathInner(top, false, depth + 1) +
              "</mrow><mrow>" + latexToMathInner(bot, false, depth + 1) + "</mrow></mfrac><mo>)</mo></mrow>"
            );
            lastKind = "group";
            lastCmd = cmd;
            continue;
          }
          if (cmd === "sqrt") {
            const opt = readBalanced("[", "]");
            const body = readRawArg();
            if (opt !== null) {
              nodes.push("<mroot><mrow>" + latexToMathInner(body, false, depth + 1) + "</mrow><mrow>" + latexToMathInner(opt, false, depth + 1) + "</mrow></mroot>");
            } else {
              nodes.push("<msqrt><mrow>" + latexToMathInner(body, false, depth + 1) + "</mrow></msqrt>");
            }
            lastKind = "group";
            lastCmd = cmd;
            continue;
          }
          if (cmd === "text" || cmd === "textrm" || cmd === "textup" || cmd === "mbox" || cmd === "operatorname") {
            const txt = readRawArg().replace(/\\\\([%$_{}&# ])/g, "$1");
            nodes.push("<mtext>" + esc(txt) + "</mtext>");
            lastKind = "text";
            lastCmd = cmd;
            continue;
          }
          if (cmd === "mathrm" || cmd === "mathbf" || cmd === "textbf" || cmd === "mathit" || cmd === "textit" || cmd === "mathbb" || cmd === "mathcal" || cmd === "mathsf" || cmd === "mathtt") {
            const variantMap = {
              mathrm: "normal", mathbf: "bold", textbf: "bold", mathit: "italic",
              textit: "italic", mathbb: "double-struck", mathcal: "script", mathsf: "sans-serif", mathtt: "monospace",
            };
            const arg = readRawArg();
            const inner = (cmd === "textbf" || cmd === "textit") ? ("<mtext>" + esc(arg) + "</mtext>") : latexToMathInner(arg, displayMode, depth + 1);
            nodes.push('<mrow mathvariant="' + variantMap[cmd] + '">' + inner + "</mrow>");
            lastKind = "group";
            lastCmd = cmd;
            continue;
          }
          if (MATH_ACCENT_MAP[cmd]) {
            const arg = readRawArg();
            nodes.push('<mover accent="true"><mrow>' + latexToMathInner(arg, false, depth + 1) + "</mrow><mo>" + esc(MATH_ACCENT_MAP[cmd]) + "</mo></mover>");
            lastKind = "group";
            lastCmd = cmd;
            continue;
          }
          if (cmd === "underline") {
            const arg = readRawArg();
            nodes.push('<munder accentunder="true"><mrow>' + latexToMathInner(arg, false, depth + 1) + "</mrow><mo>_</mo></munder>");
            lastKind = "group";
            lastCmd = cmd;
            continue;
          }
          if (cmd === "boxed") {
            const arg = readRawArg();
            nodes.push('<mrow style="border:1px solid currentColor;padding:1px 4px">' + latexToMathInner(arg, displayMode, depth + 1) + "</mrow>");
            lastKind = "group";
            lastCmd = cmd;
            continue;
          }
          if (cmd === "cancel") {
            const arg = readRawArg();
            nodes.push('<mrow style="text-decoration:line-through">' + latexToMathInner(arg, displayMode, depth + 1) + "</mrow>");
            lastKind = "group";
            lastCmd = cmd;
            continue;
          }
          if (cmd === "color" || cmd === "textcolor") {
            readRawArg();
            if (cmd === "textcolor") {
              nodes.push("<mrow>" + latexToMathInner(readRawArg(), displayMode, depth + 1) + "</mrow>");
            }
            continue;
          }
          if (cmd === "left" || cmd === "right" || cmd === "big" || cmd === "Big" || cmd === "bigg" || cmd === "Bigg" || cmd === "bigl" || cmd === "bigr" || cmd === "Bigl" || cmd === "Bigr") {
            const delim = readDelim();
            if (delim) nodes.push('<mo stretchy="true">' + esc(delim) + "</mo>");
            lastKind = "op";
            lastCmd = cmd;
            continue;
          }
          if (cmd === "quad") { nodes.push('<mspace width="1em"/>'); lastKind = "space"; lastCmd = ""; continue; }
          if (cmd === "qquad") { nodes.push('<mspace width="2em"/>'); lastKind = "space"; lastCmd = ""; continue; }
          if (cmd === "displaystyle" || cmd === "textstyle" || cmd === "scriptstyle" || cmd === "limits" || cmd === "nolimits") {
            continue;
          }
          if (cmd === "begin") {
            const env = (readRawArg() || "").trim();
            const endTok = "\\\\end{" + env + "}";
            const endIdx = s.indexOf(endTok, i);
            if (endIdx !== -1) {
              const body = s.slice(i, endIdx);
              i = endIdx + endTok.length;
              nodes.push(renderEnv(env, body));
              lastKind = "group";
              lastCmd = env;
              continue;
            }
          }
          if (cmd === "not") {
            skipWs();
            const nxt = readRawArg();
            if (nxt === "=") { nodes.push("<mo>≠</mo>"); lastKind = "op"; continue; }
            if (nxt === "\\\\in") { nodes.push("<mo>∉</mo>"); lastKind = "op"; continue; }
            if (nxt === "\\\\equiv") { nodes.push("<mo>≢</mo>"); lastKind = "op"; continue; }
          }
          if (MATH_FN_SET.has(cmd)) {
            const label = cmd === "bmod" ? "mod" : cmd === "pmod" ? ("(mod " + readRawArg() + ")") : cmd;
            nodes.push("<mo>" + esc(label) + "</mo>");
            lastKind = "fn";
            lastCmd = cmd;
            continue;
          }
          if (MATH_SYM_MAP[cmd]) {
            const sym = MATH_SYM_MAP[cmd];
            const isGreek = /^[α-ωΑ-Ωϵεϑϖϱςϕφ]$/.test(sym);
            nodes.push((isGreek ? "<mi>" : "<mo>") + esc(sym) + (isGreek ? "</mi>" : "</mo>"));
            lastKind = isGreek ? "id" : "op";
            lastCmd = cmd;
            continue;
          }
          nodes.push("<mi>" + esc(cmd) + "</mi>");
          lastKind = "id";
          lastCmd = cmd;
          continue;
        }

        const numMatch = s.slice(i).match(/^\\d+(?:,\\d{3})*(?:\\.\\d+)?/);
        if (numMatch) {
          nodes.push("<mn>" + esc(numMatch[0]) + "</mn>");
          i += numMatch[0].length;
          lastKind = "num";
          lastCmd = "";
          continue;
        }

        if (/[A-Za-z]/.test(ch)) {
          nodes.push("<mi>" + esc(ch) + "</mi>");
          i++;
          lastKind = "id";
          lastCmd = "";
          continue;
        }

        if (/[^\\x00-\\x7F]/.test(ch) && !MATH_OP_SET.has(ch)) {
          const st = i;
          while (i < len && /[^\\x00-\\x7F]/.test(s[i]) && !MATH_OP_SET.has(s[i])) i++;
          nodes.push("<mtext>" + esc(s.slice(st, i)) + "</mtext>");
          lastKind = "text";
          lastCmd = "";
          continue;
        }

        const outOp = ch === "-" ? "−" : ch;
        nodes.push("<mo>" + esc(outOp) + "</mo>");
        i++;
        lastKind = "op";
        lastCmd = "";
      }
      return nodes.join("");
    }

    function latexToMathHtml(rawTex, displayMode) {
      const cleaned = String(rawTex || "").replace(/[\\u200b\\ufeff]/g, "").trim();
      if (!cleaned) return "";
      const inner = latexToMathInner(cleaned, Boolean(displayMode), 0);
      const mathEl = '<math xmlns="http://www.w3.org/1998/Math/MathML"' + (displayMode ? ' display="block"' : "") + ">" + inner + "</math>";
      return displayMode ? ('<div class="math-block-wrap">' + mathEl + "</div>") : mathEl;
    }

    function renderMd(raw) {
      if (!raw) return "";
      const codeBlocks = [];
      const inlineCodes = [];
      const mathBlocks = [];
      const mathInlines = [];
      const links = [];
      const imgs = [];
      let text = String(raw).replace(/\\r\\n?/g, "\\n").replace(/[\\u200b\\ufeff]/g, "");

      // 1. Protect fenced code blocks (triple or quadruple backticks)
      text = text.replace(/([ \\t]*)(\\x60{3,4})([^\\n\\x60]*)\\n([\\s\\S]*?)[ \\t]*\\2/g, (_, lead, _fence, rawLang, code) => {
        const idx = codeBlocks.length;
        const lang = String(rawLang || "").trim().slice(0, 24);
        let cleanedCode = code.replace(/\\n+$/, "");
        if (lead) {
          cleanedCode = cleanedCode.split("\\n").map((ln) => (ln.startsWith(lead) ? ln.slice(lead.length) : ln)).join("\\n");
        }
        const body = "<pre><code>" + esc(cleanedCode) + "</code></pre>";
        codeBlocks.push(lang ? ('<div class="code-wrap"><span class="code-lang">' + esc(lang) + "</span>" + body + "</div>") : body);
        return lead + "\\u0000CB" + idx + "\\u0000";
      });

      // 2. Protect inline code (single or double backticks)
      text = text.replace(/(\\x60{1,2})([^\\n\\x60]+?)\\1/g, (_, _ticks, code) => {
        const idx = inlineCodes.length;
        inlineCodes.push("<code>" + esc(code.trim()) + "</code>");
        return "\\u0000IC" + idx + "\\u0000";
      });

      // 3. Protect display math ($$...$$ and \\[...\\])
      text = text.replace(/([ \\t]*)\\$\\$([\\s\\S]+?)\\$\\$/g, (full, lead, tex) => {
        if (!tex.trim()) return full;
        const idx = mathBlocks.length;
        mathBlocks.push(latexToMathHtml(tex, true));
        return "\\n" + lead + "\\u0000MB" + idx + "\\u0000\\n";
      });
      text = text.replace(/([ \\t]*)\\\\\\[([\\s\\S]+?)\\\\\\]/g, (full, lead, tex) => {
        if (!tex.trim()) return full;
        const idx = mathBlocks.length;
        mathBlocks.push(latexToMathHtml(tex, true));
        return "\\n" + lead + "\\u0000MB" + idx + "\\u0000\\n";
      });

      // 4. Protect escaped literal dollar sign \\$
      text = text.replace(/\\\\\\$/g, "\\u0000DLR\\u0000");

      // 5. Protect inline math (\\(...\\) and $...$ with currency guard)
      text = text.replace(/\\\\\\(([^\\n]+?)\\\\\\)/g, (full, tex) => {
        if (!tex.trim()) return full;
        const idx = mathInlines.length;
        mathInlines.push(latexToMathHtml(tex, false));
        return "\\u0000MI" + idx + "\\u0000";
      });
      text = text.replace(/(?<!\\$)\\$(?!\\$)([^\\n$]+?)(?<!\\\\)\\$(?!\\$)/g, (full, tex) => {
        if (!tex || /^\\s|\\s$/.test(tex)) return full;
        const hasMathOp = /[\\\\^_{}=+\\-*/×÷<>±≤≥≠≈]/.test(tex);
        if (!hasMathOp && /^\\d[\\d,.]*(?:[kKmMbB])?(?:\\s|$)/.test(tex) && /\\s[A-Za-z\\u0E00-\\u0E7F]{2,}/.test(tex)) {
          return full;
        }
        const idx = mathInlines.length;
        mathInlines.push(latexToMathHtml(tex, false));
        return "\\u0000MI" + idx + "\\u0000";
      });

      // 6. Escape remaining HTML strictly
      text = esc(text);

      const fmtInline = (seg) => {
        let s = seg;
        s = s.replace(/&lt;(u|sup|sub)&gt;([\\s\\S]*?)&lt;\\/\\1&gt;/gi, (_, t, inner) => {
          const lt = t.toLowerCase();
          return "<" + lt + ">" + inner + "</" + lt + ">";
        });
        s = s.replace(/\\*\\*\\*([^\\s*](?:[\\s\\S]*?[^\\s*])?)\\*\\*\\*/g, "<strong><em>$1</em></strong>");
        s = s.replace(/\\*\\*([^\\s*](?:[\\s\\S]*?[^\\s*])?)\\*\\*/g, "<strong>$1</strong>");
        s = s.replace(/(?<!\\*)\\*([^\\s*](?:[^*\\n]*?[^\\s*])?)\\*(?!\\*)/g, "<em>$1</em>");
        s = s.replace(/(?<![A-Za-z0-9_])_([^\\s_](?:[^_\\n]*?[^\\s_])?)_(?![A-Za-z0-9_])/g, "<em>$1</em>");
        s = s.replace(/~~([^\\s~](?:[^~\\n]*?[^\\s~])?)~~/g, "<del>$1</del>");
        return s;
      };

      // 7. Extract images and safe http(s) links before inline emphasis so URLs stay untouched
      text = text.replace(/!\\[([^\\]]*)\\]\\(((?:https?:\\/\\/|\\/api\\/uploads\\/)[^\\s)]+)\\)/g, (_, alt, rawUrl) => {
        const src = rawUrl.startsWith("/api/uploads/") ? (API_BASE + rawUrl) : rawUrl;
        const idx = imgs.length;
        imgs.push('<a href="' + src + '" target="_blank" rel="noreferrer"><img class="inline-gen-img" src="' + src + '" alt="' + alt + '" loading="lazy" /></a>');
        return "\\u0000IM" + idx + "\\u0000";
      });
      text = text.replace(/\\[([^\\]]+)\\]\\((https?:\\/\\/[^\\s)]+)\\)/g, (_, label, url) => {
        const idx = links.length;
        links.push('<a href="' + url + '" target="_blank" rel="noreferrer">' + fmtInline(label) + "</a>");
        return "\\u0000LN" + idx + "\\u0000";
      });

      const restoreAll = (h) => {
        let out = h;
        links.forEach((v, i) => { out = out.replaceAll("\\u0000LN" + i + "\\u0000", () => v); });
        imgs.forEach((v, i) => { out = out.replaceAll("\\u0000IM" + i + "\\u0000", () => v); });
        mathInlines.forEach((v, i) => { out = out.replaceAll("\\u0000MI" + i + "\\u0000", () => v); });
        mathBlocks.forEach((v, i) => { out = out.replaceAll("\\u0000MB" + i + "\\u0000", () => v); });
        inlineCodes.forEach((v, i) => { out = out.replaceAll("\\u0000IC" + i + "\\u0000", () => v); });
        codeBlocks.forEach((v, i) => { out = out.replaceAll("\\u0000CB" + i + "\\u0000", () => v); });
        out = out.replaceAll("\\u0000DLR\\u0000", () => "$");
        return out;
      };

      const splitTableRow = (ln) => {
        const trimmed = ln.trim().replace(/^\\|/, "").replace(/(?<!\\\\)\\|$/, "");
        const cells = [];
        let cur = "";
        for (let k = 0; k < trimmed.length; k++) {
          if (trimmed[k] === "\\\\" && trimmed[k + 1] === "|") { cur += "|"; k++; continue; }
          if (trimmed[k] === "|") { cells.push(cur.trim()); cur = ""; continue; }
          cur += trimmed[k];
        }
        cells.push(cur.trim());
        return cells;
      };
      const isTableSep = (ln) => {
        if (!ln || !ln.includes("|")) return false;
        const cells = splitTableRow(ln);
        return cells.length >= 1 && cells.every((c) => /^:?-{3,}:?$/.test(c));
      };
      const indentWidth = (ws) => ws.replace(/\\t/g, "  ").length;
      const parseListLine = (ln) => {
        const ulm = ln.match(/^([ \\t]*)[-*+•◦▪][ \\t]+(.*)$/);
        if (ulm) return { indent: indentWidth(ulm[1]), tag: "ul", num: null, text: ulm[2] };
        const olm = ln.match(/^([ \\t]*)(\\d+)[.)][ \\t]+(.*)$/);
        if (olm) return { indent: indentWidth(olm[1]), tag: "ol", num: parseInt(olm[2], 10), text: olm[3] };
        return null;
      };

      const renderBlockLines = (lines) => {
        let html = "";
        let pLines = [];
        const listStack = [];
        let inChips = false;
        let pendingListBlank = false;

        const flushPara = () => {
          if (!pLines.length) return;
          html += "<p>" + fmtInline(pLines.join("<br>")) + "</p>";
          pLines = [];
        };
        const closeListTo = (predicate) => {
          while (listStack.length && predicate(listStack[listStack.length - 1])) {
            const top = listStack.pop();
            if (top.hasOpenLi) html += "</li>";
            html += "</" + top.tag + ">";
          }
        };
        const closeAllLists = () => {
          closeListTo(() => true);
          pendingListBlank = false;
        };
        const closeChips = () => {
          if (inChips) { html += "</div>"; inChips = false; }
        };
        const closeAll = () => { flushPara(); closeAllLists(); closeChips(); };

        const peekNextNonEmpty = (fromIdx) => {
          for (let j = fromIdx; j < lines.length; j++) {
            if (lines[j].trim()) return lines[j];
          }
          return null;
        };

        for (let idx = 0; idx < lines.length; idx++) {
          const line = lines[idx];
          const trimmed = line.trim();

          if (!trimmed) {
            flushPara();
            closeChips();
            if (listStack.length) {
              const nxt = peekNextNonEmpty(idx + 1);
              if (nxt) {
                const nxtList = parseListLine(nxt);
                const nxtLead = indentWidth((nxt.match(/^([ \\t]*)/) || ["", ""])[1]);
                if ((nxtList && nxtList.indent >= listStack[0].indent) || nxtLead > listStack[0].indent) {
                  pendingListBlank = true;
                  continue;
                }
              }
              closeAllLists();
            }
            continue;
          }

          const chipMatch = trimmed.match(/^\\[\\[NOMSOD_CHIP:(.+)\\]\\]$/);
          if (chipMatch) {
            flushPara();
            closeAllLists();
            if (!inChips) { html += '<div class="chip-row">'; inChips = true; }
            const chipLabel = chipMatch[1].trim();
            html += '<button class="reply-chip" type="button" data-chip="' + chipLabel + '" onclick="sendQuickReply(this.dataset.chip)">↪ ' + chipLabel + "</button>";
            continue;
          }

          if (/^\\u0000(?:CB|MB)\\d+\\u0000$/.test(trimmed)) {
            const lead = indentWidth((line.match(/^([ \\t]*)/) || ["", ""])[1]);
            if (listStack.length && lead > listStack[listStack.length - 1].indent && listStack[listStack.length - 1].hasOpenLi) {
              html += trimmed;
              pendingListBlank = false;
            } else {
              closeAll();
              html += trimmed;
            }
            continue;
          }

          if (/^(?:---+|\\*\\*\\*+|___+)$/.test(trimmed)) {
            closeAll();
            html += "<hr>";
            continue;
          }

          const hMatch = trimmed.match(/^(#{1,6})[ \\t]+(.+?)(?:[ \\t]+#+)?$/);
          if (hMatch) {
            closeAll();
            const lvl = hMatch[1].length;
            html += "<h" + lvl + ">" + fmtInline(hMatch[2].trim()) + "</h" + lvl + ">";
            continue;
          }

          if (/^[ \\t]*&gt;(?:[ \\t]|$)/.test(line)) {
            closeAll();
            const bqLines = [];
            while (idx < lines.length && /^[ \\t]*&gt;(?:[ \\t]|$)/.test(lines[idx])) {
              bqLines.push(lines[idx].replace(/^[ \\t]*&gt;[ \\t]?/, ""));
              idx++;
            }
            idx--;
            html += "<blockquote>" + renderBlockLines(bqLines) + "</blockquote>";
            continue;
          }

          if (trimmed.includes("|") && idx + 1 < lines.length && isTableSep(lines[idx + 1])) {
            closeAll();
            const headers = splitTableRow(line);
            const seps = splitTableRow(lines[idx + 1]);
            const aligns = seps.map((c) => {
              if (c.startsWith(":") && c.endsWith(":")) return "center";
              if (c.endsWith(":")) return "right";
              return "left";
            });
            let thtml = '<div class="table-wrap"><table><thead><tr>';
            headers.forEach((h, ci) => {
              const al = aligns[ci] && aligns[ci] !== "left" ? (' style="text-align:' + aligns[ci] + '"') : "";
              thtml += "<th" + al + ">" + fmtInline(h) + "</th>";
            });
            thtml += "</tr></thead><tbody>";
            idx += 2;
            while (idx < lines.length && lines[idx].trim() && lines[idx].includes("|")) {
              const rowCells = splitTableRow(lines[idx]);
              thtml += "<tr>";
              const cols = Math.max(headers.length, rowCells.length);
              for (let ci = 0; ci < cols; ci++) {
                const al = aligns[ci] && aligns[ci] !== "left" ? (' style="text-align:' + aligns[ci] + '"') : "";
                thtml += "<td" + al + ">" + fmtInline(rowCells[ci] || "") + "</td>";
              }
              thtml += "</tr>";
              idx++;
            }
            idx--;
            thtml += "</tbody></table></div>";
            html += thtml;
            continue;
          }

          const liInfo = parseListLine(line);
          if (liInfo) {
            flushPara();
            closeChips();
            pendingListBlank = false;
            if (!listStack.length || liInfo.indent > listStack[listStack.length - 1].indent) {
              const startAttr = liInfo.tag === "ol" && liInfo.num !== 1 ? (' start="' + liInfo.num + '"') : "";
              html += "<" + liInfo.tag + startAttr + ">";
              listStack.push({ tag: liInfo.tag, indent: liInfo.indent, nextNum: liInfo.num || 1, hasOpenLi: false });
            } else {
              closeListTo((top) => top.indent > liInfo.indent);
              if (listStack.length && listStack[listStack.length - 1].tag !== liInfo.tag) {
                closeListTo((top) => top.indent === liInfo.indent);
              }
              if (!listStack.length) {
                const startAttr = liInfo.tag === "ol" && liInfo.num !== 1 ? (' start="' + liInfo.num + '"') : "";
                html += "<" + liInfo.tag + startAttr + ">";
                listStack.push({ tag: liInfo.tag, indent: liInfo.indent, nextNum: liInfo.num || 1, hasOpenLi: false });
              }
            }
            const cur = listStack[listStack.length - 1];
            if (cur.hasOpenLi) html += "</li>";
            let valAttr = "";
            if (cur.tag === "ol" && liInfo.num !== null) {
              if (liInfo.num !== cur.nextNum) valAttr = ' value="' + liInfo.num + '"';
              cur.nextNum = liInfo.num + 1;
            }
            html += "<li" + valAttr + ">" + fmtInline(liInfo.text);
            cur.hasOpenLi = true;
            continue;
          }

          if (listStack.length) {
            const lead = indentWidth((line.match(/^([ \\t]*)/) || ["", ""])[1]);
            if (lead > listStack[listStack.length - 1].indent || (!pendingListBlank && (lead >= 1 || listStack.length === 1))) {
              const sep = pendingListBlank ? '<span class="li-gap"></span>' : "<br>";
              html += sep + fmtInline(trimmed);
              pendingListBlank = false;
              continue;
            }
            if (lead > listStack[0].indent) {
              closeListTo((top) => top.indent >= lead);
              if (listStack.length && listStack[listStack.length - 1].hasOpenLi) {
                const sep = pendingListBlank ? '<span class="li-gap"></span>' : "<br>";
                html += sep + fmtInline(trimmed);
                pendingListBlank = false;
                continue;
              }
            }
            closeAllLists();
          }

          closeChips();
          pLines.push(trimmed);
        }
        closeAll();
        return html;
      };

      return restoreAll(renderBlockLines(text.split("\\n")));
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

    async function api(urlPath, opts) {
      const res = await fetch(API_BASE + urlPath, opts);
      return await res.json();
    }

    function switchTab(tab) {
      currentTab = tab;
      document.getElementById("tabChat").classList.toggle("active", tab === "chat");
      document.getElementById("tabPool").classList.toggle("active", tab === "pool");
      document.getElementById("chatView").style.display = tab === "chat" ? "flex" : "none";
      document.getElementById("poolView").style.display = tab === "pool" ? "block" : "none";
    }

    function renderSidebar(board) {
      document.getElementById("hostInfo").textContent = board.hostNode + " · " + new Date().toLocaleTimeString();
      const threads = board.threads || [];
      const sig = JSON.stringify({
        activeThreadId,
        archiveOpen,
        t: threads.map(th => [th.threadId, th.title, th.pinned, th.archived, th.activeAccountId, th.messageCount, th.isRunning, th.origin, th.linkedSessionId]),
        a: board.accounts.map(a => [a.id, a.status, a.liveRole, a.usage?.currentUsedPct, a.nodeStates]),
      });
      if (sig === lastSidebarSig) return;
      lastSidebarSig = sig;

      const tlist = document.getElementById("threadList");
      const renderThreadItem = (th) => \`
          <div class="thread-item \${th.threadId === activeThreadId ? "active" : ""}" onclick="selectThread('\${esc(th.threadId)}')">
            <span class="dot \${th.isRunning ? "running" : "idle"}"></span>
            <div class="thread-body">
              <div class="thread-title">\${esc(th.title)}</div>
              <div class="thread-meta">
                <span>\${esc(th.activeAccountId || "auto")}</span>
                <span>·</span>
                <span>\${th.messageCount} msg</span>
                \${th.linkedSessionId ? '<span>·</span><span title="Linked Nomsod Session">' + esc(th.linkedSessionId) + '</span>' : ''}
              </div>
            </div>
            <div class="thread-actions">
              <button class="th-act-btn \${th.pinned ? "pinned" : ""}" title="\${th.pinned ? "เลิกปักหมุด" : "ปักหมุดไว้ด้านบน"}" onclick="event.stopPropagation(); togglePinThread('\${esc(th.threadId)}', \${th.pinned ? "false" : "true"})">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="\${th.pinned ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="17" x2="12" y2="22"/><path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z"/></svg>
              </button>
              <button class="th-act-btn" title="แก้ชื่อห้องแชท" onclick="event.stopPropagation(); renameThread('\${esc(th.threadId)}', '\${esc(th.title)}')">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>
              </button>
              <button class="th-act-btn" title="เก็บเข้าคลัง (Archive)" onclick="event.stopPropagation(); archiveThread('\${esc(th.threadId)}', true)">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/></svg>
              </button>
            </div>
          </div>
        \`;

      const renderArchivedItem = (th) => \`
          <div class="thread-item archived \${th.threadId === activeThreadId ? "active" : ""}" onclick="selectThread('\${esc(th.threadId)}')">
            <span class="dot"></span>
            <div class="thread-body">
              <div class="thread-title">\${esc(th.title)}</div>
              <div class="thread-meta">
                <span>\${esc(th.activeAccountId || "auto")}</span>
                <span>·</span>
                <span>\${th.messageCount} msg</span>
              </div>
            </div>
            <div class="thread-actions">
              <button class="th-act-btn" title="กู้คืนห้องแชท" onclick="event.stopPropagation(); archiveThread('\${esc(th.threadId)}', false)">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>
              </button>
              <button class="th-act-btn del" title="ลบถาวร" onclick="event.stopPropagation(); removeThread('\${esc(th.threadId)}')">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>
              </button>
            </div>
          </div>
        \`;

      const activeThreads = threads.filter(th => !th.archived);
      const archivedThreads = threads.filter(th => th.archived);

      if (!activeThreads.length && !archivedThreads.length) {
        tlist.innerHTML = '<div style="padding:14px 8px;color:var(--text-3);font-size:12px;">ยังไม่มีห้องแชท กด "+ แชทใหม่" หรือพิมพ์ข้อความได้เลย</div>';
      } else {
        const myThreads = activeThreads.filter(th => th.origin !== "gemini_chat");
        const delegatedThreads = activeThreads.filter(th => th.origin === "gemini_chat");
        let html = "";
        if (myThreads.length) {
          html += '<div class="thread-section-hdr"><span>แชทของฉัน</span><span>' + myThreads.length + '</span></div>';
          html += myThreads.map(renderThreadItem).join("");
        }
        if (delegatedThreads.length) {
          html += '<div class="thread-section-hdr"><span>จาก Gemini Chat</span><span>' + delegatedThreads.length + '</span></div>';
          html += delegatedThreads.map(renderThreadItem).join("");
        }
        if (!activeThreads.length) {
          html += '<div style="padding:10px 8px;color:var(--text-3);font-size:12px;">ไม่มีแชทที่ใช้งานอยู่</div>';
        }
        if (archivedThreads.length) {
          html += '<div class="archive-section">';
          html += '<button type="button" class="archive-toggle" onclick="toggleArchiveSection()">'
            + '<span class="archive-toggle-left">'
            + '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/></svg>'
            + '<span>คลังเก็บ (Archive)</span>'
            + '</span>'
            + '<span>' + archivedThreads.length + (archiveOpen ? ' ▾' : ' ▸') + '</span>'
            + '</button>';
          if (archiveOpen) {
            html += '<div class="archive-bar"><span>กู้คืนหรือลบได้ทันที</span><button type="button" class="archive-clear-btn" onclick="emptyArchive()">ลบทั้งหมด</button></div>';
            html += archivedThreads.map(renderArchivedItem).join("");
          }
          html += '</div>';
        }
        tlist.innerHTML = html;
      }

      const foot = document.getElementById("sidePoolSummary");
      foot.innerHTML = board.accounts.map(a => {
        const dotCls = a.status === "busy" ? "running" : a.status === "idle" ? "idle" : a.status === "cooldown" ? "warn" : "err";
        let pctVal = typeof a.usage?.currentUsedPct === "number" ? a.usage.currentUsedPct : null;
        if (pctVal === null && a.nodeStates) {
          for (const ns of Object.values(a.nodeStates)) {
            if (typeof ns?.currentUsedPct === "number") {
              pctVal = ns.currentUsedPct;
              break;
            }
          }
        }
        const cur = pctVal !== null ? pctVal + "%" : "-";
        const liveTag = a.liveRole === "controller" ? " (ctrl)" : "";
        return \`
          <div class="mini-acc" onclick="switchTab('pool')">
            <div class="mini-acc-left">
              <span class="dot \${dotCls}"></span>
              <span class="mini-acc-name">\${esc(a.id)}\${liveTag}</span>
            </div>
            <span class="mini-pct">\${cur}</span>
          </div>
        \`;
      }).join("");
    }

    function renderMessageInnerHtml(m) {
      if (m.role === "system") {
        return '<div class="bubble">' + esc(m.text) + '</div>';
      }
      if (m.role === "user") {
        let attHtml = "";
        if (Array.isArray(m.attachments) && m.attachments.length) {
          attHtml = '<div class="msg-attachments">' + m.attachments.map(a => {
            const url = API_BASE + (a.url || "");
            if (a.mimeType && a.mimeType.startsWith("image/")) {
              return '<a href="' + esc(url) + '" target="_blank" rel="noreferrer"><img class="att-thumb" src="' + esc(url) + '" alt="' + esc(a.name) + '" /></a>';
            }
            return '<a class="att-file-chip" href="' + esc(url) + '" target="_blank" rel="noreferrer">📎 ' + esc(a.name || "file") + '</a>';
          }).join("") + '</div>';
        }
        return attHtml + (m.text ? '<div class="bubble">' + esc(m.text) + '</div>' : '');
      }

      const isRunning = m.status === "running";
      let inner = "";
      if (isRunning) {
        inner = '<div class="running-box"><div class="spinner"></div><div>กำลังทำงานบน <strong>' + esc(m.accountId || "worker") + '</strong>' + (m.latestEvent ? '<div class="meta" style="margin-top:2px;">' + esc(m.latestEvent) + '</div>' : '') + '</div></div>';
      } else if (m.text) {
        inner = renderMd(m.text);
      } else if (m.error) {
        inner = '<div style="color:var(--err);">Error: ' + esc(m.error) + '</div>';
      } else {
        inner = '<div class="meta">(ไม่มีข้อความตอบกลับ)</div>';
      }

      const artifacts = (m.artifactPaths || []).map(p => '<span class="artifact-chip">' + esc(p) + '</span>').join(" ");
      const effortLabels = { low: "คิด: ต่ำ", medium: "คิด: ปานกลาง", high: "คิด: สูง" };
      const effortBadge = m.thinkingEffort && effortLabels[m.thinkingEffort] ? effortLabels[m.thinkingEffort] : "";
      const metaParts = [
        m.accountEmail || m.accountId || "",
        m.selectedModel || "",
        effortBadge,
        m.resultSource ? m.resultSource : "",
        m.status && m.status !== "done" ? m.status : "",
      ].filter(Boolean).join(" · ");

      return \`
        <div class="bubble">\${inner}</div>
        <div class="msg-meta">
          <span>\${esc(metaParts)}</span>
          \${artifacts}
          \${m.tabUrl ? '<a href="' + esc(m.tabUrl) + '" target="_blank" rel="noreferrer">Open Chat</a>' : ''}
          \${isRunning && m.taskId ? '<button class="btn sm" onclick="cancelTask(\\'' + esc(m.taskId) + '\\')">Cancel</button>' : ''}
        </div>
      \`;
    }

    function getMessageKey(m) {
      if (m && typeof m.id === "string" && m.id.trim()) return "id:" + m.id.trim();
      if (m && m.taskId) return (m.role || "assistant") + ":" + String(m.taskId);
      return "seq:" + String(m?.seq ?? "");
    }

    function isTerminalMsgStatus(status) {
      return status === "done" || status === "failed" || status === "error" || status === "cancelled" || status === "canceled";
    }

    function mergeMessageRecord(prev, next) {
      if (!prev) return next;
      if (!next) return prev;
      const prevTerm = isTerminalMsgStatus(prev.status);
      const nextTerm = isTerminalMsgStatus(next.status);
      const prevUp = String(prev.updatedAt || prev.createdAt || "");
      const nextUp = String(next.updatedAt || next.createdAt || "");
      let primary = next;
      let secondary = prev;
      if (prevTerm && !nextTerm) {
        const isNewerRetry = prev.status !== "done" && Boolean(nextUp && prevUp && nextUp > prevUp);
        if (!isNewerRetry) {
          primary = prev;
          secondary = next;
        }
      } else if (prevTerm === nextTerm && prevUp && nextUp && prevUp > nextUp) {
        primary = prev;
        secondary = next;
      }
      return {
        ...secondary,
        ...primary,
        text: (typeof primary.text === "string" && primary.text.length > 0) ? primary.text : (secondary.text || ""),
        error: primary.error || secondary.error || null,
        resultSource: primary.resultSource || secondary.resultSource || null,
        selectedModel: primary.selectedModel || secondary.selectedModel || null,
        thinkingEffort: primary.thinkingEffort || secondary.thinkingEffort || null,
        tabUrl: primary.tabUrl || secondary.tabUrl || null,
        latestEvent: isTerminalMsgStatus(primary.status) ? (primary.latestEvent || null) : (primary.latestEvent || secondary.latestEvent || null),
        artifactPaths: (primary.artifactPaths && primary.artifactPaths.length) ? primary.artifactPaths : (secondary.artifactPaths || []),
        attachments: (primary.attachments && primary.attachments.length) ? primary.attachments : (secondary.attachments || []),
      };
    }

    function compareMessages(a, b) {
      const ca = String(a?.createdAt || "");
      const cb = String(b?.createdAt || "");
      if (ca !== cb) return ca.localeCompare(cb);
      const ra = a?.role === "user" ? 0 : 1;
      const rb = b?.role === "user" ? 0 : 1;
      if (ra !== rb) return ra - rb;
      const sa = Number(a?.seq) || 0;
      const sb = Number(b?.seq) || 0;
      if (sa !== sb) return sa - sb;
      return getMessageKey(a).localeCompare(getMessageKey(b));
    }

    function mergeMessageLists(existingList, incomingList) {
      const byKey = new Map();
      for (const m of existingList || []) {
        const k = getMessageKey(m);
        byKey.set(k, mergeMessageRecord(byKey.get(k), m));
      }
      for (const m of incomingList || []) {
        const k = getMessageKey(m);
        byKey.set(k, mergeMessageRecord(byKey.get(k), m));
      }
      return Array.from(byKey.values()).sort(compareMessages);
    }

    function messageSig(m) {
      return [getMessageKey(m), m.status, m.text?.length || 0, m.text?.slice(-40) || "", m.latestEvent || "", m.error || "", m.tabUrl || "", m.selectedModel || "", m.thinkingEffort || "", (m.artifactPaths || []).length].join("|");
    }

    function renderModelSelect() {
      const modelSel = document.getElementById("chatModelSelect");
      if (!modelSel) return;
      const workers = boardData?.accounts || [];
      const accSelVal = document.getElementById("chatAccountSelect")?.value || "";
      const targetAccId = activeThreadMeta?.activeAccountId || accSelVal || "";
      const targetAcc = targetAccId ? workers.find(a => a.id === targetAccId) : null;

      const modelList = [];
      const seen = new Set();
      const addModels = (arr) => {
        for (const m of (Array.isArray(arr) ? arr : [])) {
          const label = typeof m === "string" ? m : String(m?.label || "").trim();
          if (!label || seen.has(label.toLowerCase())) continue;
          seen.add(label.toLowerCase());
          modelList.push({ label, description: typeof m === "object" ? String(m?.description || "") : "" });
        }
      };
      if (targetAcc) {
        addModels(targetAcc.usage?.availableModels);
        if (modelList.length === 0) {
          const targetProv = targetAcc.provider || "gemini_web";
          for (const a of workers) {
            if (a.id !== targetAcc.id && (a.provider || "gemini_web") === targetProv) {
              addModels(a.usage?.availableModels);
            }
          }
        }
      } else {
        for (const a of workers) addModels(a.usage?.availableModels);
      }

      const curHint = targetAcc?.usage?.currentModel ? " (" + targetAcc.usage.currentModel + ")" : "";
      const sig = targetAccId + "|" + curHint + "|" + JSON.stringify(modelList.map(m => m.label));
      if (sig === lastModelSig) return;
      lastModelSig = sig;

      const prevVal = modelSel.value;
      modelSel.innerHTML =
        '<option value="">โมเดล: ค่าเริ่มต้น' + esc(curHint) + '</option>' +
        modelList.map(m => '<option value="' + esc(m.label) + '">' + esc(m.label) + (m.description ? ' — ' + esc(m.description.slice(0, 32)) : '') + '</option>').join("");
      if (prevVal && modelList.some(m => m.label === prevVal)) {
        modelSel.value = prevVal;
      } else {
        modelSel.value = "";
      }
    }

    function renderChatHeaderAndControls() {
      const sel = document.getElementById("chatAccountSelect");
      const workers = boardData?.accounts || [];
      const selSig = JSON.stringify(workers.map(a => [a.id, a.status, a.provider, a.supportsMcp, a.usage?.currentUsedPct]));
      if (selSig !== lastSelectSig) {
        const prevSel = sel.value;
        lastSelectSig = selSig;
        sel.innerHTML = '<option value="">Auto (โควตาเหลือน้อยสุด)</option>' +
          workers.map(a => {
            const isEnt = a.provider === "gemini_enterprise";
            const isAipass = a.provider === "aipass";
            const isChatOnly = a.supportsMcp === false || isEnt || isAipass;
            const pct = typeof a.usage?.currentUsedPct === "number" ? " · " + a.usage.currentUsedPct + "%" : "";
            const tag = isEnt ? "Enterprise · แชท" : (isAipass ? "AiPASS · แชท" : (isChatOnly ? "แชทอย่างเดียว" : ""));
            const stLabel = a.status === "busy" ? "กำลังทำงาน" : a.status;
            const meta = [tag, stLabel + pct].filter(Boolean).join(" · ");
            return '<option value="' + esc(a.id) + '">' + esc(a.id) + ' (' + esc(meta) + ')</option>';
          }).join("");
        sel.value = prevSel;
      }

      const titleEl = document.getElementById("roomTitle");
      const renameActiveBtn = document.getElementById("btnRenameActive");
      const badgesEl = document.getElementById("roomBadges");
      const linksEl = document.getElementById("roomLinks");
      const btnSend = document.getElementById("btnSendChat");

      if (!activeThreadMeta) {
        lastSyncedModeThreadId = null;
        titleEl.textContent = "แชทใหม่";
        if (renameActiveBtn) renameActiveBtn.style.display = "none";
        badgesEl.innerHTML = "";
        linksEl.innerHTML = "";
        sel.disabled = false;
        btnSend.disabled = isSending;
        syncModeLockForSelectedAccount();
        renderModelSelect();
        return;
      }

      if (renameActiveBtn) renameActiveBtn.style.display = "inline-flex";
      if (lastSyncedModeThreadId !== activeThreadMeta.threadId) {
        lastSyncedModeThreadId = activeThreadMeta.threadId;
        if (activeThreadMeta.activeMode) {
          setChatMode(activeThreadMeta.activeMode);
        }
      }
      renderModelSelect();
      syncEffortSelectVisibility();

      titleEl.textContent = activeThreadMeta.title || "แชทใหม่";
      const activeAcc = (boardData?.accounts || []).find(a => a.id === activeThreadMeta.activeAccountId);
      const curPct = typeof activeAcc?.usage?.currentUsedPct === "number" ? activeAcc.usage.currentUsedPct + "%" : null;

      let badges = "";
      if (activeThreadMeta.activeAccountId) {
        badges += '<span class="pill ' + esc(activeAcc?.status || "idle") + '">' + esc(activeThreadMeta.activeAccountId) + (curPct ? " · " + curPct : "") + '</span> ';
      }
      if (activeThreadMeta.activeTabUrl) {
        badges += '<span class="pill sticky">ต่อแชทเดิมอัตโนมัติ</span> ';
      }
      if (activeThreadMeta.rollingSummary) {
        badges += '<span class="pill">Compacted</span> ';
      }
      if (activeThreadMeta.linkedSessionId) {
        badges += '<span class="pill sticky" style="cursor:pointer;" title="คลิกเพื่อเปลี่ยนหรือยกเลิกการผูก Nomsod Session" onclick="bindThreadSession()">Session: ' + esc(activeThreadMeta.linkedSessionId) + '</span>';
      }
      badgesEl.innerHTML = badges;

      let rightLinks = "";
      rightLinks += '<button class="btn sm ghost" onclick="bindThreadSession()">' + (activeThreadMeta.linkedSessionId ? "แก้ Session" : "+ ผูก Session") + '</button>';
      if (activeThreadMeta.activeAccountId && !activeThreadMeta.isRunning && loadedMessages.length > 0) {
        rightLinks += '<button class="btn sm" onclick="compactSwitchThread()">สลับไอดี (Compact)</button>';
      }
      if (activeThreadMeta.activeTabUrl) {
        const providerLabel =
          activeAcc?.provider === "aipass"
            ? "AiPASS"
            : activeAcc?.provider === "gemini_enterprise"
              ? "Enterprise"
              : activeThreadMeta.activeTabUrl.includes("aipass.net/chat")
                ? "AiPASS"
                : "Gemini";
        rightLinks += '<a href="' + esc(activeThreadMeta.activeTabUrl) + '" target="_blank" rel="noreferrer" class="meta">เปิดห้องจริงใน ' + providerLabel + ' ↗</a>';
      }
      linksEl.innerHTML = rightLinks;

      if (loadedMessages.length > 0 && activeThreadMeta.activeAccountId) {
        sel.value = activeThreadMeta.activeAccountId;
        sel.disabled = true;
      } else {
        sel.disabled = false;
      }
      syncModeLockForSelectedAccount();

      btnSend.disabled = isSending || Boolean(activeThreadMeta.isRunning);
    }

    function renderMessagesDiff(forceRebuild = false) {
      const listEl = document.getElementById("messagesList");
      const wasNearBottom = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 100;

      if (!activeThreadMeta) {
        if (renderedThreadId !== "__empty__" || forceRebuild) {
          renderedThreadId = "__empty__";
          renderedMsgSigs.clear();
          listEl.innerHTML = \`
            <div class="empty-state">
              <h2>เริ่มคุยกับ Gemini Worker Pool</h2>
              <div>แต่ละห้องแชทจะจำแชทเดิมบน Gemini Web ให้อัตโนมัติ แสดงผลลัพธ์เต็มไม่ตัดความยาว รองรับแนบไฟล์/รูป และถ้าไอดีเดิมโควตาเต็มหรือกดสลับไอดี ระบบจะ Compact บริบทส่งต่อไปไอดีใหม่ให้ในห้องเดิม</div>
            </div>
          \`;
        }
        return;
      }

      if (renderedThreadId !== activeThreadId || forceRebuild) {
        renderedThreadId = activeThreadId;
        renderedMsgSigs.clear();
        listEl.innerHTML = "";
      }

      if (!loadedMessages.length) {
        if (!listEl.querySelector(".empty-state")) {
          listEl.innerHTML = '<div class="empty-state"><h2>ห้องนี้พร้อมใช้งานแล้ว</h2><div>พิมพ์คำสั่งหรือแนบไฟล์ด้านล่างเพื่อเริ่มทำงานในห้องนี้</div></div>';
        }
        return;
      } else {
        const emptyEl = listEl.querySelector(".empty-state");
        if (emptyEl) emptyEl.remove();
      }

      // Top "Load older" bar
      let topBar = listEl.querySelector(".load-more-bar");
      if (hasMoreOlder) {
        if (!topBar) {
          topBar = document.createElement("div");
          topBar.className = "load-more-bar";
          listEl.prepend(topBar);
        }
        topBar.innerHTML = '<button class="btn sm ghost" onclick="loadOlderMessages()" ' + (isLoadingOlder ? "disabled" : "") + '>' +
          (isLoadingOlder ? "กำลังโหลดข้อความเก่า..." : "↑ โหลดข้อความเก่าเพิ่ม (เหลืออีก " + remainingOlder + " ข้อความ)") +
          '</button>';
      } else if (topBar) {
        topBar.remove();
      }

      // Incremental DOM sync keyed by globally stable message id (never node-local autoincrement seq).
      const existingByKey = new Map();
      for (const el of Array.from(listEl.querySelectorAll(":scope > .msg-row"))) {
        const k = el.getAttribute("data-msg-key");
        if (k && !existingByKey.has(k)) {
          existingByKey.set(k, el);
        } else {
          el.remove();
        }
      }
      const activeKeys = new Set(loadedMessages.map(getMessageKey));
      for (const [k, el] of existingByKey.entries()) {
        if (!activeKeys.has(k)) {
          el.remove();
          renderedMsgSigs.delete(k);
        }
      }
      let cursor = topBar ? topBar.nextSibling : listEl.firstChild;
      for (const m of loadedMessages) {
        const key = getMessageKey(m);
        const sig = messageSig(m);
        let row = existingByKey.get(key);
        if (row) {
          if (renderedMsgSigs.get(key) !== sig) {
            row.innerHTML = renderMessageInnerHtml(m);
            renderedMsgSigs.set(key, sig);
          }
        } else {
          row = document.createElement("div");
          row.className = "msg-row " + (m.role || "assistant");
          row.setAttribute("data-msg-key", key);
          row.setAttribute("data-seq", String(m.seq ?? ""));
          row.innerHTML = renderMessageInnerHtml(m);
          renderedMsgSigs.set(key, sig);
        }
        if (row !== cursor) {
          listEl.insertBefore(row, cursor || null);
        } else {
          cursor = cursor.nextSibling;
        }
      }

      if (wasNearBottom) {
        listEl.scrollTop = listEl.scrollHeight;
      }
    }

    function renderPool(board) {
      const sig = JSON.stringify({
        a: board.accounts.map(a => [a.id, a.email, a.profileName, a.status, a.liveRole, a.provider, a.supportsMcp, a.lastError, a.usage?.plan, a.usage?.currentModel, a.usage?.currentResetText, a.usage?.currentUsedPct, a.usage?.weeklyUsedPct, a.usage?.checkedAt]),
        t: board.recentTasks.map(t => [t.taskId, t.threadId, t.status, t.assignedAccountId, t.controllerEmail, t.nomsodSessionId, t.resultSummary?.length, t.error, t.tabUrl]),
        h: board.health ? [board.health.runningCount, board.health.maxConcurrent, board.health.counts, (board.health.stalled || []).map(x => x.taskId), (board.health.zombie || []).map(x => x.taskId), (board.health.needsYou || []).map(x => x.taskId)] : null,
      });
      if (sig === lastPoolSig) return;
      lastPoolSig = sig;

      const h = board.health || { maxConcurrent: 3, runningCount: 0, counts: { working: 0, stalled: 0, zombie: 0, needsYou: 0 }, stalled: [], zombie: [], needsYou: [] };
      const healthCountEl = document.getElementById("healthSummaryCount");
      if (healthCountEl) {
        healthCountEl.textContent = "Concurrency " + h.runningCount + "/" + h.maxConcurrent;
      }
      const healthStripEl = document.getElementById("healthStrip");
      if (healthStripEl) {
        const problemItems = [
          ...(h.zombie || []),
          ...(h.stalled || []),
          ...(h.needsYou || []),
        ];
        const chips =
          '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">' +
            '<span class="pill idle">Working: ' + (h.counts?.working || 0) + '</span>' +
            '<span class="pill ' + ((h.counts?.stalled || 0) > 0 ? 'cooldown' : '') + '">Stalled: ' + (h.counts?.stalled || 0) + '</span>' +
            '<span class="pill ' + ((h.counts?.zombie || 0) > 0 ? 'needs_auth' : '') + '">Zombie: ' + (h.counts?.zombie || 0) + '</span>' +
            '<span class="pill ' + ((h.counts?.needsYou || 0) > 0 ? 'needs_auth' : '') + '">Needs You: ' + (h.counts?.needsYou || 0) + '</span>' +
          '</div>';
        const probsHtml = problemItems.length
          ? problemItems.map(p =>
              '<div class="task-item" style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 12px;">' +
                '<div><strong>[' + esc(p.health) + '] ' + esc(p.title || p.taskId) + '</strong>' +
                '<div class="meta">' + esc(p.taskId) + ' · worker: ' + esc(p.assignedAccountId || '-') + (p.reason ? ' · ' + esc(p.reason) : '') + (p.error ? ' · ' + esc(p.error) : '') + '</div></div>' +
                '<button class="btn sm primary" data-nudge-id="' + esc(p.taskId) + '">Nudge / Retry</button>' +
              '</div>'
            ).join("")
          : '<div class="meta" style="padding:4px 2px;">ไม่พบ Worker ค้างหรือหลุด (All clear)</div>';
        healthStripEl.innerHTML = chips + probsHtml;
        healthStripEl.querySelectorAll("[data-nudge-id]").forEach(btn => {
          btn.addEventListener("click", () => nudgeTask(btn.getAttribute("data-nudge-id")));
        });
      }

      document.getElementById("accCount").textContent = board.accounts.length + " account(s)";
      document.getElementById("taskCount").textContent = board.recentTasks.length + " task(s)";

      document.getElementById("accountsGrid").innerHTML = board.accounts.map(a => {
        const u = a.usage || {};
        const clampPct = (v) => Math.max(0, Math.min(100, Number.isFinite(v) ? v : 0));
        const curPct = typeof u.currentUsedPct === "number" && Number.isFinite(u.currentUsedPct) ? clampPct(u.currentUsedPct) : null;
        const wkPct = typeof u.weeklyUsedPct === "number" && Number.isFinite(u.weeklyUsedPct) ? clampPct(u.weeklyUsedPct) : null;
        const isBusy = a.status === "busy";
        const nodeStateEntries = Object.entries(a.nodeStates || {});
        const nodePillsHtml = nodeStateEntries.length
          ? '<div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:6px;">' +
              nodeStateEntries.map(([nodeName, ns]) => {
                const isSelf = nodeName === board.hostNode;
                return '<span class="pill ' + esc(ns?.status || "needs_auth") + '" title="สถานะบนเครื่อง ' + esc(nodeName) + '">' +
                  esc(nodeName) + (isSelf ? " (นี้)" : "") + ": " + esc(ns?.status || "needs_auth") + '</span>';
              }).join("") +
            '</div>'
          : '';
        const isEnt = a.provider === "gemini_enterprise";
        const isAipass = a.provider === "aipass";
        const isChatOnly = a.supportsMcp === false || isEnt || isAipass;
        const capPillHtml = isEnt
          ? '<span class="pill sticky">Enterprise · Chat Only</span>'
          : isAipass
            ? '<span class="pill sticky">AiPASS · Chat Only</span>'
            : (isChatOnly ? '<span class="pill sticky">Chat Only</span>' : '');
        const metersHtml = isEnt
          ? '<div class="meta" style="margin:6px 0 4px;">โหมดแชทอย่างเดียว (ไม่มีตัวนับโควตาหน้า /usage' + (u.currentModel ? ' · โมเดล: ' + esc(u.currentModel) : '') + ')</div>'
          : isAipass
            ? (curPct !== null
                ? '<div class="meter-block">' +
                    '<div class="row"><span class="brand-sub">Daily Credits</span><span class="meta">' + curPct + '%</span></div>' +
                    '<div class="bar"><div class="' + barClass(curPct) + '" style="width:' + curPct + '%"></div></div>' +
                    '<div class="countdown" data-reset="' + esc(u.currentResetAt || "") + '">' + (u.currentResetText ? esc(u.currentResetText) + " · " : "") + '<span>' + esc(fmtCountdown(u.currentResetAt)) + '</span></div>' +
                  '</div>'
                : '<div class="meta" style="margin:6px 0 4px;">AiPASS โหมดแชทอย่างเดียว' + (u.currentModel ? ' · โมเดล: ' + esc(u.currentModel) : '') + '</div>')
            : '<div class="meter-block">' +
              '<div class="row"><span class="brand-sub">Current Window</span><span class="meta">' + (curPct !== null ? curPct + "%" : "N/A") + '</span></div>' +
              '<div class="bar"><div class="' + barClass(curPct || 0) + '" style="width:' + (curPct || 0) + '%"></div></div>' +
              '<div class="countdown" data-reset="' + esc(u.currentResetAt || "") + '">' + (u.currentResetText ? esc(u.currentResetText) + " · " : "") + '<span>' + esc(fmtCountdown(u.currentResetAt)) + '</span></div>' +
            '</div>' +
            '<div class="meter-block">' +
              '<div class="row"><span class="brand-sub">Weekly Limit</span><span class="meta">' + (wkPct !== null ? wkPct + "%" : "N/A") + '</span></div>' +
              '<div class="bar"><div class="' + barClass(wkPct || 0) + '" style="width:' + (wkPct || 0) + '%"></div></div>' +
              '<div class="countdown" data-reset="' + esc(u.weeklyResetAt || "") + '">' + (u.weeklyResetText ? esc(u.weeklyResetText) + " · " : "") + '<span>' + esc(fmtCountdown(u.weeklyResetAt)) + '</span></div>' +
            '</div>';
        return \`
          <div class="card">
            <div class="row">
              <div>
                <div class="email">\${esc(a.email || a.id)}</div>
                <div class="meta">\${esc(a.id)} · \${esc(a.profileName)} · \${esc(u.plan || (isEnt ? "ENTERPRISE" : isAipass ? "AIPASS" : "-"))}</div>
              </div>
              <div style="display:flex;gap:4px;flex-wrap:wrap;justify-content:flex-end;">
                <span class="pill \${esc(a.status)}">\${esc(a.status)}</span>
                \${capPillHtml}
                <span class="pill role \${a.liveRole === "working" ? "role-working" : a.liveRole === "controller" ? "role-controller" : ""}">\${esc(a.liveRole || "pool")}</span>
              </div>
            </div>
            \${nodePillsHtml}
            \${metersHtml}
            \${a.lastError ? '<div class="meta" style="color:var(--err);">' + esc(a.lastError) + '</div>' : ''}
            <div class="card-actions">
              <button class="btn sm" \${isBusy ? "disabled" : ""} onclick="checkQuota('\${esc(a.id)}')">\${isEnt ? "Check Status" : "Check Quota"}</button>
              <button class="btn sm" \${isBusy ? "disabled" : ""} onclick="takeover('\${esc(a.id)}')">Takeover Login</button>
              \${a.status !== "idle" ? '<button class="btn sm" onclick="markIdle(\\'' + esc(a.id) + '\\')">Set Idle</button>' : ''}
            </div>
          </div>
        \`;
      }).join("");

      document.getElementById("tasksList").innerHTML = board.recentTasks.map(t => \`
        <div class="task-item">
          <div class="row">
            <div>
              <strong>\${esc(t.title || t.taskId)}</strong>
              <div class="meta">\${esc(t.taskId)} · worker: \${esc(t.assignedAccountId)}\${t.controllerEmail ? " · ctrl: " + esc(t.controllerEmail) : ""}\${t.nomsodSessionId ? " · session: " + esc(t.nomsodSessionId) : ""}\${t.resultSource ? " · " + esc(t.resultSource) : ""}</div>
            </div>
            <div style="display:flex;align-items:center;gap:8px;">
              \${t.threadId ? '<button class="btn sm" data-open-room="' + esc(t.threadId) + '">Open Room</button>' : ''}
              \${t.tabUrl ? '<a href="' + esc(t.tabUrl) + '" target="_blank" rel="noreferrer" class="meta">Open Chat</a>' : ''}
              <span class="pill \${esc(t.status)}">\${esc(t.status)}</span>
              \${t.status === "running" ? '<button class="btn sm" onclick="cancelTask(\\'' + esc(t.taskId) + '\\')">Cancel</button>' : ''}
            </div>
          </div>
          \${t.resultSummary ? '<div class="summary">' + esc(t.resultSummary) + '</div>' : ''}
          \${t.error ? '<div class="meta" style="color:var(--err);">Error: ' + esc(t.error) + '</div>' : ''}
        </div>
      \`).join("");
      document.querySelectorAll("#tasksList [data-open-room]").forEach(btn => {
        btn.addEventListener("click", () => {
          const tid = btn.getAttribute("data-open-room");
          if (!tid) return;
          switchTab("chat");
          selectThread(tid);
        });
      });
    }

    function renderPendingFiles() {
      const box = document.getElementById("pendingFiles");
      if (!pendingAttachments.length) {
        box.innerHTML = "";
        return;
      }
      box.innerHTML = pendingAttachments.map((f, idx) => {
        const thumb = f.mimeType && f.mimeType.startsWith("image/")
          ? '<img src="' + esc(API_BASE + f.url) + '" alt="" />'
          : '<span>📎</span>';
        return '<span class="pending-chip">' + thumb + '<span>' + esc(f.name) + '</span><button type="button" onclick="removePendingFile(' + idx + ')">×</button></span>';
      }).join("");
    }

    window.removePendingFile = (idx) => {
      pendingAttachments.splice(idx, 1);
      renderPendingFiles();
    };

    async function uploadFileObj(file) {
      if (file.size > 18 * 1024 * 1024) {
        showToast("ไฟล์ใหญ่เกิน 18 MB: " + file.name);
        return;
      }
      showToast("กำลังอัปโหลด " + file.name + "...");
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error("Read file failed"));
        reader.readAsDataURL(file);
      });
      const base64 = dataUrl.includes(",") ? dataUrl.split(",")[1] : dataUrl;
      const res = await api("/api/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          filename: file.name || "paste.png",
          mimeType: file.type || "application/octet-stream",
          dataBase64: base64,
        }),
      });
      if (!res.ok) {
        showToast("อัปโหลดไม่สำเร็จ: " + (res.error || "error"));
        return;
      }
      pendingAttachments.push(res.file);
      renderPendingFiles();
      showToast("แนบไฟล์ " + res.file.name + " แล้ว");
    }

    async function loadThread(threadId, { reset = false } = {}) {
      const reqSeq = ++threadLoadSeq;
      if (!threadId) {
        activeThreadMeta = null;
        loadedMessages = [];
        hasMoreOlder = false;
        remainingOlder = 0;
        oldestLoadedSeq = null;
        renderChatHeaderAndControls();
        renderMessagesDiff(true);
        return;
      }
      const res = await api("/api/threads/" + encodeURIComponent(threadId) + "?limit=" + PAGE_SIZE);
      if (reqSeq !== threadLoadSeq || threadId !== activeThreadId) return;
      if (!res.ok || !res.thread) {
        activeThreadId = null;
        activeThreadMeta = null;
        loadedMessages = [];
        renderChatHeaderAndControls();
        renderMessagesDiff(true);
        return;
      }
      const th = res.thread;
      const incoming = th.messages || [];
      if (reset || renderedThreadId !== threadId) {
        loadedMessages = mergeMessageLists([], incoming);
        activeThreadMeta = th;
        hasMoreOlder = Boolean(th.hasMore);
        remainingOlder = Number(th.remainingOlder) || 0;
        oldestLoadedSeq = th.oldestSeq || null;
        renderChatHeaderAndControls();
        renderMessagesDiff(true);
        const listEl = document.getElementById("messagesList");
        listEl.scrollTop = listEl.scrollHeight;
      } else {
        // Merge updated tail messages by stable id while keeping terminal replies over stale peer snapshots.
        loadedMessages = mergeMessageLists(loadedMessages, incoming);
        const isActiveStatus = (s) => s === "running" || s === "queued" || s === "pending";
        const hasRunningMerged = loadedMessages.some(m => m.role === "assistant" && isActiveStatus(m.status));
        const incomingHasRunning = incoming.some(m => m.role === "assistant" && isActiveStatus(m.status));
        const stalePeerRunning = Boolean(th.isRunning) && incomingHasRunning && !hasRunningMerged;
        activeThreadMeta = {
          ...th,
          isRunning: stalePeerRunning ? false : Boolean(th.isRunning || hasRunningMerged),
        };
        if (!oldestLoadedSeq || (th.oldestSeq && th.oldestSeq < oldestLoadedSeq)) {
          oldestLoadedSeq = th.oldestSeq;
          hasMoreOlder = Boolean(th.hasMore);
          remainingOlder = Number(th.remainingOlder) || 0;
        }
        renderChatHeaderAndControls();
        renderMessagesDiff(false);
      }
    }

    window.loadOlderMessages = async () => {
      if (!activeThreadId || !hasMoreOlder || isLoadingOlder || !oldestLoadedSeq) return;
      const targetThreadId = activeThreadId;
      const startSeq = threadLoadSeq;
      isLoadingOlder = true;
      renderMessagesDiff(false);
      const listEl = document.getElementById("messagesList");
      const prevScrollHeight = listEl.scrollHeight;
      const prevScrollTop = listEl.scrollTop;
      try {
        const res = await api("/api/threads/" + encodeURIComponent(targetThreadId) + "?limit=" + PAGE_SIZE + "&beforeSeq=" + oldestLoadedSeq);
        if (targetThreadId !== activeThreadId || startSeq !== threadLoadSeq) return;
        if (res.ok && res.thread) {
          const older = res.thread.messages || [];
          loadedMessages = mergeMessageLists(loadedMessages, older);
          hasMoreOlder = Boolean(res.thread.hasMore);
          remainingOlder = Number(res.thread.remainingOlder) || 0;
          oldestLoadedSeq = res.thread.oldestSeq || (loadedMessages.length ? loadedMessages[0].seq : oldestLoadedSeq);
          // Rebuild order cleanly then restore exact scroll position
          renderMessagesDiff(true);
          const delta = listEl.scrollHeight - prevScrollHeight;
          listEl.scrollTop = prevScrollTop + delta;
        }
      } finally {
        isLoadingOlder = false;
        if (targetThreadId === activeThreadId) renderMessagesDiff(false);
      }
    };

    async function refresh() {
      refreshInFlight = true;
      try {
        const board = await api("/api/board");
        boardData = board;
        if (!activeThreadId && !userDraftingNewChat && board.threads?.length) {
          const firstActive = board.threads.find(t => !t.archived);
          if (firstActive) activeThreadId = firstActive.threadId;
        }
        renderSidebar(board);
        renderPool(board);
        if (activeThreadId) {
          await loadThread(activeThreadId, { reset: false });
        } else {
          renderChatHeaderAndControls();
          renderMessagesDiff(false);
        }
      } catch {
        // ignore transient network poll error
      } finally {
        refreshInFlight = false;
      }
    }

    window.switchTab = switchTab;
    window.selectThread = async (id) => {
      userDraftingNewChat = false;
      activeThreadId = id;
      switchTab("chat");
      lastSidebarSig = "";
      renderSidebar(boardData);
      await loadThread(id, { reset: true });
    };

    window.toggleArchiveSection = () => {
      archiveOpen = !archiveOpen;
      lastSidebarSig = "";
      if (boardData) renderSidebar(boardData);
    };

    window.archiveThread = async (threadId, nextArchived) => {
      const res = await api("/api/threads/" + encodeURIComponent(threadId), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ archived: Boolean(nextArchived) }),
      });
      if (!res || res.ok === false) {
        showToast("Error: " + (res?.error || "อัปเดตคลังไม่สำเร็จ"));
        return;
      }
      if (nextArchived && activeThreadId === threadId) {
        threadLoadSeq += 1;
        activeThreadId = null;
        activeThreadMeta = null;
        loadedMessages = [];
      }
      showToast(nextArchived ? "เก็บห้องแชทเข้าคลังแล้ว" : "กู้คืนห้องแชทแล้ว");
      lastSidebarSig = "";
      await refresh();
    };

    window.emptyArchive = async () => {
      const res = await api("/api/threads/archived", { method: "DELETE" });
      if (!res || res.ok === false) {
        showToast("Error: " + (res?.error || "ลบคลังไม่สำเร็จ"));
        return;
      }
      if (activeThreadMeta?.archived) {
        threadLoadSeq += 1;
        activeThreadId = null;
        activeThreadMeta = null;
        loadedMessages = [];
      }
      archiveOpen = false;
      showToast("ลบห้องแชทในคลังทั้งหมดแล้ว (" + (res.deleted || 0) + " ห้อง)");
      lastSidebarSig = "";
      await refresh();
    };

    window.removeThread = async (id) => {
      const res = await api("/api/threads/" + encodeURIComponent(id), { method: "DELETE" });
      if (!res || res.ok === false) {
        showToast("Error: " + (res?.error || "ลบห้องไม่สำเร็จ"));
        return;
      }
      if (activeThreadId === id) {
        threadLoadSeq += 1;
        activeThreadId = null;
        activeThreadMeta = null;
        loadedMessages = [];
      }
      showToast("ลบห้องแชทถาวรแล้ว");
      lastSidebarSig = "";
      await refresh();
    };

    window.togglePinThread = async (threadId, nextPinned) => {
      const res = await api("/api/threads/" + encodeURIComponent(threadId), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pinned: Boolean(nextPinned) }),
      });
      if (!res.ok) {
        showToast("อัปเดตหมุดไม่สำเร็จ: " + (res.error || "error"));
        return;
      }
      showToast(nextPinned ? "ปักหมุดห้องแชทแล้ว" : "เลิกปักหมุดห้องแชทแล้ว");
      lastSidebarSig = "";
      await refresh();
    };

    window.renameThread = async (threadId, currentTitle) => {
      const next = prompt("แก้ไขชื่อห้องแชท:", currentTitle || "");
      if (next === null) return;
      const trimmed = next.trim();
      if (!trimmed) return;
      const res = await api("/api/threads/" + encodeURIComponent(threadId), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: trimmed }),
      });
      if (!res.ok) {
        showToast("เปลี่ยนชื่อห้องไม่สำเร็จ: " + (res.error || "error"));
        return;
      }
      if (activeThreadMeta && activeThreadMeta.threadId === threadId) {
        activeThreadMeta.title = res.thread?.title || trimmed;
      }
      showToast("เปลี่ยนชื่อห้องแชทแล้ว");
      lastSidebarSig = "";
      await refresh();
    };

    window.renameActiveThread = () => {
      if (!activeThreadMeta) return;
      window.renameThread(activeThreadMeta.threadId, activeThreadMeta.title || "");
    };

    window.bindThreadSession = async () => {
      if (!activeThreadId) return;
      const current = activeThreadMeta?.linkedSessionId || "";
      const next = prompt(
        "ระบุ Nomsod MCP sessionId เพื่อผูกกับห้องแชทนี้ (ปล่อยว่างแล้วกด OK เพื่อยกเลิกการผูก):",
        current
      );
      if (next === null) return;
      const res = await api("/api/threads/" + encodeURIComponent(activeThreadId) + "/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ linkedSessionId: next.trim() }),
      });
      if (!res.ok) {
        showToast("ผูก Session ไม่สำเร็จ: " + (res.error || "error"));
        return;
      }
      showToast(next.trim() ? "ผูกกับ Session: " + next.trim() + " แล้ว" : "ยกเลิกการผูก Session แล้ว");
      await refresh();
    };

    window.nudgeTask = async (taskId) => {
      showToast("กำลัง Nudge / รันงาน " + taskId + " ใหม่...");
      const res = await api("/api/tasks/" + encodeURIComponent(taskId) + "/nudge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      if (!res.ok) {
        showToast("Nudge ไม่สำเร็จ: " + (res.error || "error"));
        return;
      }
      showToast("Nudge สำเร็จ -> ส่งไปไอดี " + (res.assignedAccountId || "worker"));
      await refresh();
    };

    window.compactSwitchThread = async () => {
      if (!activeThreadId) return;
      showToast("กำลังให้แชทเดิมสรุปบริบท (Compact) เพื่อเตรียมสลับไอดี...");
      const res = await api("/api/threads/" + encodeURIComponent(activeThreadId) + "/compact-switch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      if (!res.ok) {
        showToast("Error: " + (res.error || "สลับไอดีไม่สำเร็จ"));
      } else if (res.mode === "compact_dispatched") {
        showToast("ส่งคำสั่ง Compact ไปที่ " + res.accountId + " แล้ว รอสักครู่...");
      } else {
        showToast("สลับไปไอดี " + (res.nextAccountId || "Auto") + " แล้ว (พร้อมส่งต่อบริบทในรอบถัดไป)");
      }
      await refresh();
    };

    window.checkQuota = async (accountId) => {
      showToast("กำลังเช็คโควตา " + (accountId || "ทุกไอดี") + "...");
      const res = await api("/api/quota-check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId }),
      });
      showToast(res.ok ? "อัปเดตโควตาแล้ว" : ("Error: " + res.error));
      await refresh();
    };

    window.addEnterpriseAccount = async () => {
      const id = prompt("ตั้งชื่อ ID สำหรับบัญชีใหม่ (เช่น gunnctm-enterprise หรือ gunnctm-aipass):", "");
      if (!id || !id.trim()) return;
      const email = prompt("อีเมลของบัญชีนี้ (เช่น gunnctm@gmail.com):", "");
      if (email === null) return;
      const startUrl = prompt(
        "URL เริ่มต้น (https://de.aipass.net/ge/open สำหรับ Enterprise ผ่าน AiPASS, https://de.aipass.net/chat สำหรับ AiPASS, หรือว่างไว้สำหรับ Gemini Web Chat-only):",
        "https://de.aipass.net/ge/open"
      );
      if (startUrl === null) return;
      const profileNameInput = prompt("ชื่อ Chrome Profile สำหรับแชร์ล็อกอิน (ว่างไว้เพื่อสร้างโปรไฟล์แยกอัตโนมัติ):", "");
      if (profileNameInput === null) return;
      const trimmedUrl = startUrl.trim();
      let provider = "gemini_web";
      if (trimmedUrl) {
        try {
          const parsedUrl = new URL(trimmedUrl);
          if (parsedUrl.protocol === "https:") {
            const host = parsedUrl.hostname.toLowerCase();
            const pLower = parsedUrl.pathname.toLowerCase();
            if (
              host === "vertexaisearch.cloud.google" ||
              (host === "de.aipass.net" && (pLower === "/ge/open" || pLower.startsWith("/ge/open/")))
            ) {
              provider = "gemini_enterprise";
            } else if (host === "de.aipass.net") {
              provider = "aipass";
            }
          }
        } catch {}
      }
      const noteText =
        provider === "gemini_enterprise"
          ? "Gemini Enterprise (Chat-only)"
          : provider === "aipass"
            ? "AiPASS (Chat-only)"
            : "Chat-only account";
      const res = await api("/api/account-status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accountId: id.trim(),
          email: email.trim(),
          ...(profileNameInput.trim() ? { profileName: profileNameInput.trim() } : {}),
          provider,
          supportsMcp: false,
          startUrl: trimmedUrl,
          status: "needs_auth",
          note: noteText,
        }),
      });
      if (!res || !res.ok) {
        showToast("Error: " + (res?.error || "เพิ่มบัญชีไม่สำเร็จ"));
        return;
      }
      lastPoolSig = "";
      lastSelectSig = "";
      await refresh();
    };

    window.smartLogin = async () => {
      const res = await api("/api/smart-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      showToast(
        res.ok
          ? "เปิด Chrome แล้ว — ล็อกอินเมลไหนก็ได้ พอปิดหน้าต่างระบบจะจัดเข้าการ์ดให้อัตโนมัติ"
          : ("Error: " + res.error)
      );
    };

    window.takeover = async (accountId) => {
      const res = await api("/api/takeover", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId }),
      });
      showToast(res.ok ? ("เปิด Chrome สำหรับ " + accountId + " แล้ว") : ("Error: " + res.error));
    };

    window.markIdle = async (accountId) => {
      await api("/api/account-status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId, status: "idle" }),
      });
      showToast(accountId + " -> idle");
      await refresh();
    };

    window.cancelTask = async (taskId) => {
      await api("/api/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ taskId }),
      });
      showToast("ยกเลิกงาน " + taskId);
      await refresh();
    };

    window.sendQuickReply = (chipText) => {
      const clean = String(chipText || "").trim();
      if (!clean) return;
      if (isSending || activeThreadMeta?.isRunning) {
        showToast("รอให้คำตอบรอบนี้เสร็จก่อนแล้วค่อยกดตัวเลือกครับ");
        return;
      }
      sendChatMessage(clean);
    };

    async function sendChatMessage(overrideText = null) {
      if (isSending || activeThreadMeta?.isRunning) return;
      const input = document.getElementById("chatInput");
      const text = typeof overrideText === "string" ? overrideText.trim() : input.value.trim();
      if (!text && !pendingAttachments.length) return;
      isSending = true;
      renderChatHeaderAndControls();
      try {
        let tid = activeThreadId;
        if (!tid) {
          const created = await api("/api/threads", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ title: (text || pendingAttachments[0]?.name || "แชทใหม่").slice(0, 60) }),
          });
          if (!created.ok) throw new Error(created.error || "สร้างห้องไม่สำเร็จ");
          tid = created.thread.threadId;
          activeThreadId = tid;
          userDraftingNewChat = false;
        }
        const preferredAccountId = document.getElementById("chatAccountSelect").disabled
          ? undefined
          : (document.getElementById("chatAccountSelect").value || undefined);
        const mode = currentChatMode === "chat" ? "chat" : "work";
        const selectedModel = document.getElementById("chatModelSelect")?.value || null;
        const effortSel = document.getElementById("chatEffortSelect");
        const thinkingEffort = (mode === "chat" && effortSel && effortSel.style.display !== "none") ? (effortSel.value || null) : null;

        const res = await api("/api/threads/" + encodeURIComponent(tid) + "/send", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            prompt: text || "กรุณาวิเคราะห์ไฟล์/รูปภาพที่แนบมา",
            accountId: preferredAccountId,
            mode,
            selectedModel,
            thinkingEffort,
            attachments: pendingAttachments,
          }),
        });
        if (!res.ok) throw new Error(res.error || "ส่งข้อความไม่สำเร็จ");
        input.value = "";
        pendingAttachments = [];
        renderPendingFiles();
        if (res.switchedAccount) {
          showToast("สลับไอดีอัตโนมัติ -> " + res.assignedAccountId);
        } else if (res.resumedSameChat) {
          showToast("ส่งต่อแชทเดิมบน " + res.assignedAccountId);
        } else {
          showToast("เริ่มงานบน " + res.assignedAccountId);
        }
        await loadThread(tid, { reset: false });
        const listEl = document.getElementById("messagesList");
        listEl.scrollTop = listEl.scrollHeight;
      } catch (err) {
        showToast("Error: " + (err.message || err));
      } finally {
        isSending = false;
        renderChatHeaderAndControls();
      }
    }

    document.getElementById("btnNewChat").onclick = () => {
      threadLoadSeq += 1;
      userDraftingNewChat = true;
      activeThreadId = null;
      activeThreadMeta = null;
      loadedMessages = [];
      hasMoreOlder = false;
      remainingOlder = 0;
      oldestLoadedSeq = null;
      switchTab("chat");
      lastSidebarSig = "";
      renderSidebar(boardData || { accounts: [], threads: [], hostNode: "" });
      renderChatHeaderAndControls();
      renderMessagesDiff(true);
      document.getElementById("chatInput").focus();
    };
    document.getElementById("tabChat").onclick = () => switchTab("chat");
    document.getElementById("tabPool").onclick = () => switchTab("pool");
    document.getElementById("btnRefresh").onclick = refresh;
    document.getElementById("btnCheckAll").onclick = () => checkQuota(null);
    document.getElementById("btnSendChat").onclick = sendChatMessage;
    document.querySelectorAll("#chatModeToggle .mode-btn").forEach((btn) => {
      btn.onclick = () => setChatMode(btn.dataset.mode);
    });
    document.getElementById("chatAccountSelect").addEventListener("change", () => {
      syncModeLockForSelectedAccount();
      lastModelSig = "";
      renderModelSelect();
    });

    // Infinite scroll upward to load older messages
    document.getElementById("messagesList").addEventListener("scroll", (e) => {
      if (e.target.scrollTop < 80 && hasMoreOlder && !isLoadingOlder) {
        loadOlderMessages();
      }
    });

    // File picker, drag-drop, and clipboard paste
    const fileInput = document.getElementById("fileInput");
    document.getElementById("btnAttach").onclick = () => fileInput.click();
    fileInput.onchange = async () => {
      for (const f of Array.from(fileInput.files || [])) {
        await uploadFileObj(f);
      }
      fileInput.value = "";
    };
    const composerBox = document.getElementById("composerBox");
    composerBox.addEventListener("dragover", (e) => { e.preventDefault(); composerBox.classList.add("dragover"); });
    composerBox.addEventListener("dragleave", () => composerBox.classList.remove("dragover"));
    composerBox.addEventListener("drop", async (e) => {
      e.preventDefault();
      composerBox.classList.remove("dragover");
      for (const f of Array.from(e.dataTransfer?.files || [])) {
        await uploadFileObj(f);
      }
    });
    document.getElementById("chatInput").addEventListener("paste", async (e) => {
      const items = Array.from(e.clipboardData?.items || []);
      for (const item of items) {
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f) {
            e.preventDefault();
            await uploadFileObj(f);
          }
        }
      }
    });
    document.getElementById("chatInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        sendChatMessage();
      }
    });

    setInterval(() => {
      document.querySelectorAll(".countdown[data-reset]").forEach(el => {
        const iso = el.getAttribute("data-reset");
        const span = el.querySelector("span");
        if (iso && span) span.textContent = fmtCountdown(iso);
      });
    }, 1000);

    setInterval(() => {
      if (!refreshInFlight) void refresh();
    }, 3000);
    refresh();
  </script>
</body>
</html>`;

// Tracks Chrome profile directories currently undergoing a quota/email check so launches cannot collide on shared profiles.
const activeProfileChecks = new Map();
const getActiveProfileCheck = (profileDir) => {
  const key = canonicalProfileDir(profileDir);
  return key ? activeProfileChecks.get(key) || null : null;
};
const getAccountIdsUnderProfileCheck = () => {
  if (activeProfileChecks.size === 0) return [];
  const activeKeys = new Set(activeProfileChecks.keys());
  return listAccounts()
    .filter((a) => {
      const key = canonicalProfileDir(a.profileDir);
      return key && activeKeys.has(key);
    })
    .map((a) => a.id);
};
const makeProfileCheckBusyError = (acc, checkingId) => {
  const err = new Error(
    `Shared Chrome profile "${acc.profileName}" is currently running a quota check (${checkingId}). Wait for it to finish before starting "${acc.id}".`
  );
  err.statusCode = 409;
  return err;
};

const server = http.createServer(async (req, res) => {
  try {
    if (!isAuthorizedRequest(req)) {
      sendJson(res, 403, { ok: false, error: "forbidden_remote_or_token" });
      return;
    }
    if ((req.method === "POST" || req.method === "PATCH" || req.method === "DELETE") && !isSafeOriginForMutation(req)) {
      sendJson(res, 403, { ok: false, error: "cross_origin_forbidden" });
      return;
    }
    const url = new URL(req.url || "/", `http://${req.headers.host || `127.0.0.1:${PORT}`}`);
    const pathname = url.pathname;

    if (req.method === "GET" && (pathname === "/favicon.ico" || pathname === "/api/nomsod-icon.png")) {
      const isIco = pathname === "/favicon.ico";
      const iconPath = path.resolve(__dirname, "../../assets", isIco ? "nomsod-mcp-transparent.ico" : "nomsod-mcp-transparent.png");
      if (!fs.existsSync(iconPath)) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": isIco ? "image/x-icon" : "image/png",
        "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff",
      });
      fs.createReadStream(iconPath).pipe(res);
      return;
    }

    if (req.method === "GET" && pathname === "/") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(HTML);
      return;
    }

    if (req.method === "GET" && pathname === "/api/board") {
      reconcileStaleTasks();
      sendJson(res, 200, getPoolBoard(25, { onlinePeerNodes: getOnlinePeerNodesSet() }));
      return;
    }

    if (req.method === "GET" && pathname === "/api/health") {
      reconcileStaleTasks();
      const stalledMs = Number(url.searchParams.get("stalledMs")) || 180_000;
      const directLoopback =
        isLoopback(req.socket?.remoteAddress || "") && !req.headers["x-forwarded-for"];
      sendJson(res, 200, {
        ok: true,
        hostNode: getLocalNodeName(),
        ...(directLoopback
          ? {
              pid: process.pid,
              scriptPath: __filename,
              ...(RUNTIME_VERSION ? { runtimeVersion: RUNTIME_VERSION } : {})
            }
          : {}),
        ...getWorkerHealthReport({ stalledMs })
      });
      return;
    }

    if (req.method === "GET" && pathname === "/api/cluster/registry") {
      sendJson(res, 200, { ok: true, ...exportAccountRegistry() });
      return;
    }

    if (req.method === "POST" && pathname === "/api/cluster/registry/merge") {
      const body = await readBody(req);
      const merged = mergeAccountRegistry(body.accounts, { remoteNodeName: body.hostNode });
      sendJson(res, 200, { ok: true, ...merged });
      return;
    }

    if (req.method === "GET" && pathname === "/api/cluster/threads") {
      sendJson(res, 200, { ok: true, ...exportThreadsSnapshot() });
      return;
    }

    if (req.method === "POST" && pathname === "/api/cluster/threads/merge") {
      const body = await readBody(req, 10 * 1024 * 1024);
      const merged = mergeThreadsSnapshot(body);
      sendJson(res, 200, { ok: true, ...merged });
      return;
    }

    if (req.method === "POST" && pathname === "/api/cluster/execute") {
      const body = await readBody(req, 25 * 1024 * 1024);
      const prompt = String(body.prompt || "").trim();
      if (!prompt) return sendJson(res, 400, { ok: false, error: "Missing prompt" });
      reconcileStaleTasks();
      assertConcurrencyCapacity();
      const explicitClusterAcc = body.accountId ? getAccount(sanitizeId(body.accountId)) : null;
      if (explicitClusterAcc) {
        const checkingId = getActiveProfileCheck(explicitClusterAcc.profileDir);
        if (checkingId) throw makeProfileCheckBusyError(explicitClusterAcc, checkingId);
      }
      const account = pickAvailableAccount(body.accountId || null, body.accountId ? [] : getAccountIdsUnderProfileCheck());

      const attachmentPaths = [];
      for (const att of Array.isArray(body.attachments) ? body.attachments : []) {
        if (!att?.dataBase64) continue;
        const safeBase = String(att.name || "file.bin").replace(/[^a-zA-Z0-9._-]+/g, "_").slice(-80) || "file.bin";
        const storedName = `r_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}_${safeBase}`;
        const abs = path.join(getUploadsDir(), storedName);
        fs.writeFileSync(abs, Buffer.from(String(att.dataBase64), "base64"));
        attachmentPaths.push(abs);
      }

      const mode = body.mode === "chat" ? "chat" : "work";
      const selectedModel = typeof body.selectedModel === "string" && body.selectedModel.trim() ? body.selectedModel.trim().slice(0, 80) : null;
      const thinkingEffort =
        mode === "chat" && (account.provider || "gemini_web") === "gemini_web"
          ? normalizeThinkingEffort(body.thinkingEffort)
          : null;
      const task = createTask({
        title: String(body.title || prompt).slice(0, 80),
        prompt,
        accountId: account.id,
        resumeTabUrl: body.resumeTabUrl || null,
        attachments: attachmentPaths,
        mentionNomsod: mode !== "chat",
        nomsodSessionId: body.nomsodSessionId || null,
        selectedModel,
        thinkingEffort,
        notifyTelegram: false,
        headless: account.headless,
      });
      // Always build prompt using THIS node's actual task.taskId so worker_task_report matches our DB!
      const fullPrompt = buildWorkerPrompt({
        taskId: task.taskId,
        prompt,
        handoffContext: typeof body.handoffContext === "string" ? body.handoffContext : "",
        nomsodSessionId: body.nomsodSessionId || null,
        mode,
      });
      updateTask(task.taskId, { dispatchedPrompt: fullPrompt });
      spawnRunnerForTask(task.taskId);
      sendJson(res, 200, {
        ok: true,
        remoteTaskId: task.taskId,
        hostNode: getLocalNodeName(),
        assignedAccountId: account.id,
      });
      return;
    }

    const clusterTaskGetMatch = pathname.match(/^\/api\/cluster\/tasks\/([^/]+)$/);
    if (req.method === "GET" && clusterTaskGetMatch) {
      reconcileStaleTasks();
      const taskId = decodeURIComponent(clusterTaskGetMatch[1]);
      const task = getTaskRaw(taskId);
      if (!task) return sendJson(res, 404, { ok: false, error: "Task not found" });
      sendJson(res, 200, {
        ok: true,
        hostNode: getLocalNodeName(),
        task,
        latestEvent: getLatestTaskEvent(taskId),
      });
      return;
    }

    const clusterTaskCancelMatch = pathname.match(/^\/api\/cluster\/tasks\/([^/]+)\/cancel$/);
    if (req.method === "POST" && clusterTaskCancelMatch) {
      const taskId = decodeURIComponent(clusterTaskCancelMatch[1]);
      const raw = getTaskRaw(taskId);
      if (!raw) return sendJson(res, 404, { ok: false, error: "Task not found" });
      if (raw.chromePid) killPidTree(raw.chromePid);
      if (raw.runnerPid) killPidTree(raw.runnerPid);
      updateTask(taskId, {
        status: "cancelled",
        error: "Cancelled by peer node",
        chromePid: null,
        completedAt: new Date().toISOString(),
      });
      if (raw.assignedAccountId) setAccountState(raw.assignedAccountId, { status: "idle" });
      sendJson(res, 200, { ok: true });
      return;
    }

    // Worker execution telemetry & per-task logs for ongoing development
    if (req.method === "GET" && pathname === "/api/logs") {
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") || 50)));
      const histFile = path.join(getLogsDir(), "worker-history.jsonl");
      let entries = [];
      if (fs.existsSync(histFile)) {
        const rawLines = fs.readFileSync(histFile, "utf8").split(/\r?\n/).filter(Boolean);
        entries = rawLines
          .slice(-limit)
          .reverse()
          .map((line) => {
            try {
              return JSON.parse(line);
            } catch {
              return { raw: line };
            }
          });
      }
      sendJson(res, 200, {
        ok: true,
        hostNode: getLocalNodeName(),
        logsDir: getLogsDir(),
        count: entries.length,
        entries,
      });
      return;
    }

    const taskLogMatch = pathname.match(/^\/api\/logs\/([a-zA-Z0-9._-]+)$/);
    if (req.method === "GET" && taskLogMatch) {
      const safeId = path.basename(taskLogMatch[1]).replace(/\.log$/i, "");
      const logPath = path.join(getLogsDir(), `${safeId}.log`);
      if (!fs.existsSync(logPath)) {
        sendJson(res, 404, { ok: false, error: `Log not found for ${safeId}` });
        return;
      }
      const content = fs.readFileSync(logPath, "utf8");
      sendJson(res, 200, { ok: true, taskId: safeId, hostNode: getLocalNodeName(), content });
      return;
    }

    // Serve uploaded/generated files/images safely (with peer fallback for synced threads)
    const uploadGetMatch = pathname.match(/^\/api\/uploads\/([a-zA-Z0-9._-]+)$/);
    if (req.method === "GET" && uploadGetMatch) {
      const safeName = path.basename(uploadGetMatch[1]);
      const fullPath = path.join(getUploadsDir(), safeName);
      if (!fs.existsSync(fullPath)) {
        for (const peerBase of PEERS) {
          try {
            const pr = await fetch(`${peerBase}/api/uploads/${encodeURIComponent(safeName)}`, {
              headers: { "x-workers-token": SHARED_TOKEN },
              signal: AbortSignal.timeout(8_000),
            });
            if (pr.ok) {
              const ab = await pr.arrayBuffer();
              fs.writeFileSync(fullPath, Buffer.from(ab));
              break;
            }
          } catch {
            // try next peer
          }
        }
      }
      if (!fs.existsSync(fullPath)) {
        sendJson(res, 404, { ok: false, error: "File not found" });
        return;
      }
      const ext = path.extname(safeName).toLowerCase();
      const mime = MIME_BY_EXT[ext] || "application/octet-stream";
      const headers = {
        "Content-Type": mime,
        "Cache-Control": "private, max-age=86400",
        "X-Content-Type-Options": "nosniff",
      };
      if (ext === ".svg") {
        headers["Content-Disposition"] = `attachment; filename="${safeName}"`;
        headers["Content-Security-Policy"] = "sandbox";
      }
      res.writeHead(200, headers);
      fs.createReadStream(fullPath).pipe(res);
      return;
    }

    // Upload a file/image (up to 25 MB base64 JSON payload)
    if (req.method === "POST" && pathname === "/api/uploads") {
      const body = await readBody(req, 25 * 1024 * 1024);
      const rawName = String(body.filename || "upload.bin").trim();
      const safeBase = rawName.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(-80) || "upload.bin";
      const dataBase64 = String(body.dataBase64 || "");
      if (!dataBase64) return sendJson(res, 400, { ok: false, error: "Missing dataBase64" });
      const buf = Buffer.from(dataBase64, "base64");
      if (buf.length > 20 * 1024 * 1024) {
        return sendJson(res, 413, { ok: false, error: "File exceeds 20 MB limit" });
      }
      const id = `u_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
      const storedName = `${id}_${safeBase}`;
      const absPath = path.join(getUploadsDir(), storedName);
      fs.writeFileSync(absPath, buf);
      sendJson(res, 200, {
        ok: true,
        file: {
          id,
          name: rawName,
          storedName,
          mimeType: String(body.mimeType || "application/octet-stream"),
          size: buf.length,
          absPath,
          url: `/api/uploads/${storedName}`,
        },
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/threads") {
      const body = await readBody(req);
      const thread = createThread({
        title: body.title,
        activeAccountId: body.accountId,
        linkedSessionId: body.linkedSessionId || "",
      });
      sendJson(res, 200, { ok: true, thread });
      return;
    }

    if (req.method === "DELETE" && pathname === "/api/threads/archived") {
      const deleted = deleteAllArchivedThreads();
      sendJson(res, 200, { ok: true, deleted });
      return;
    }

    const threadPatchMatch = pathname.match(/^\/api\/threads\/([^/]+)$/);
    if (req.method === "PATCH" && threadPatchMatch) {
      const threadId = decodeURIComponent(threadPatchMatch[1]);
      const body = await readBody(req);
      const patch = {};
      if (typeof body.title === "string" && body.title.trim()) {
        patch.title = body.title.trim().slice(0, 100);
      }
      if (typeof body.pinned === "boolean") {
        patch.pinned = body.pinned;
      }
      if (typeof body.archived === "boolean") {
        patch.archived = body.archived;
      }
      if (!Object.keys(patch).length) {
        return sendJson(res, 400, { ok: false, error: "No valid fields to update" });
      }
      const updated = updateThreadMeta(threadId, patch);
      if (!updated) return sendJson(res, 404, { ok: false, error: "Thread not found" });
      sendJson(res, 200, { ok: true, thread: updated });
      return;
    }

    const sessionMatch = pathname.match(/^\/api\/threads\/([^/]+)\/session$/);
    if (req.method === "POST" && sessionMatch) {
      const threadId = decodeURIComponent(sessionMatch[1]);
      const body = await readBody(req);
      const linkedSessionId = sanitizeSessionId(body.linkedSessionId);
      const updated = updateThreadMeta(threadId, { linkedSessionId });
      if (!updated) return sendJson(res, 404, { ok: false, error: "Thread not found" });
      appendThreadMessage(threadId, {
        role: "system",
        text: linkedSessionId
          ? `ผูกห้องแชทนี้กับ Nomsod Core Session: ${linkedSessionId} (เมื่อสลับไอดีจะส่งต่อด้วย Pointer แทนการส่งประวัติยาว)`
          : "ยกเลิกการผูก Nomsod Core Session แล้ว (กลับไปใช้โหมด Compact Handoff)",
      });
      sendJson(res, 200, { ok: true, thread: updated });
      return;
    }

    const nudgeMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/nudge$/);
    if (req.method === "POST" && nudgeMatch) {
      const taskId = decodeURIComponent(nudgeMatch[1]);
      if (inFlightNudges.has(taskId)) {
        return sendJson(res, 409, { ok: false, error: "Task is already being nudged" });
      }
      inFlightNudges.add(taskId);
      try {
        reconcileStaleTasks();
        const raw = getTaskRaw(taskId);
        if (!raw) return sendJson(res, 404, { ok: false, error: "Task not found" });
        if (raw.status === "done" || raw.status === "cancelled") {
          return sendJson(res, 409, { ok: false, error: `Cannot nudge a ${raw.status} task` });
        }
        const wasRunning = raw.status === "running";
        if (!wasRunning) {
          assertConcurrencyCapacity();
        }
        if (raw.chromePid) killPidTree(raw.chromePid);
        if (raw.runnerPid) killPidTree(raw.runnerPid);
        if (raw.assignedAccountId) {
          const oldAcc = getAccount(raw.assignedAccountId);
          if (oldAcc && oldAcc.status === "busy") {
            setAccountState(raw.assignedAccountId, { status: "idle", lastError: "Nudged from watchdog" });
          }
        }
        const checkedIds = getAccountIdsUnderProfileCheck();
        const exclude = [...new Set([...(raw.assignedAccountId ? [raw.assignedAccountId] : []), ...checkedIds])];
        let nextAcc;
        try {
          nextAcc = pickAvailableAccount(null, exclude);
        } catch {
          try {
            nextAcc = pickAvailableAccount(null, checkedIds);
          } catch (pickErr) {
            const msg = pickErr instanceof Error ? pickErr.message : String(pickErr);
            updateTask(
              raw.taskId,
              { status: "failed", error: `Nudge failed (no available account): ${msg}`, chromePid: null, runnerPid: null, completedAt: new Date().toISOString() },
              `Watchdog Nudge failed: ${msg}`
            );
            return sendJson(res, 503, { ok: false, error: msg });
          }
        }
        let handoffContext = "";
        let linkedSessionId = raw.nomsodSessionId || null;
        if (raw.threadId) {
          const thMeta = getThreadMeta(raw.threadId);
          linkedSessionId = linkedSessionId || thMeta?.linkedSessionId || null;
          handoffContext = buildThreadHandoffContext(raw.threadId, { excludeTaskId: raw.taskId });
          updateThreadMeta(raw.threadId, { activeAccountId: nextAcc.id, activeTabUrl: null });
          appendThreadMessage(raw.threadId, {
            role: "system",
            text: `Watchdog Nudge: สลับงาน ${raw.taskId} ไปรันใหม่บนไอดี ${nextAcc.id}`,
          });
        }
        const nextPrompt = buildWorkerPrompt({
          taskId: raw.taskId,
          prompt: raw.prompt,
          handoffContext,
          nomsodSessionId: linkedSessionId,
        });
        updateTask(
          raw.taskId,
          {
            status: "running",
            assignedAccountId: nextAcc.id,
            resumeTabUrl: null,
            dispatchedPrompt: nextPrompt,
            nomsodSessionId: linkedSessionId,
            attempt: (Number(raw.attempt) || 1) + 1,
            chromePid: null,
            runnerPid: null,
            error: null,
            completedAt: null,
            startedAt: new Date().toISOString(),
          },
          `Watchdog Nudge -> re-dispatched to "${nextAcc.id}"`
        );
        spawnRunnerForTask(raw.taskId);
        sendJson(res, 200, { ok: true, taskId: raw.taskId, assignedAccountId: nextAcc.id });
        return;
      } finally {
        inFlightNudges.delete(taskId);
      }
    }

    const threadMatch = pathname.match(/^\/api\/threads\/([^/]+)$/);
    if (threadMatch) {
      const threadId = decodeURIComponent(threadMatch[1]);
      if (req.method === "GET") {
        reconcileStaleTasks();
        const limit = Number(url.searchParams.get("limit")) || 30;
        const beforeSeqRaw = url.searchParams.get("beforeSeq");
        const beforeSeq = beforeSeqRaw ? Number(beforeSeqRaw) : null;
        const thread = getThreadWithLiveEvents(threadId, { limit, beforeSeq });
        if (!thread) return sendJson(res, 404, { ok: false, error: "Thread not found" });
        sendJson(res, 200, { ok: true, thread });
        return;
      }
      if (req.method === "DELETE") {
        const deleted = deleteThread(threadId);
        if (deleted) void syncClusterThreadsWithPeers();
        sendJson(res, 200, { ok: deleted });
        return;
      }
    }

    // Manual Compact & Switch Account in the same room
    const compactMatch = pathname.match(/^\/api\/threads\/([^/]+)\/compact-switch$/);
    if (req.method === "POST" && compactMatch) {
      const threadId = decodeURIComponent(compactMatch[1]);
      reconcileStaleTasks();
      const thread = getThreadWithLiveEvents(threadId, { limit: 1 });
      if (!thread) return sendJson(res, 404, { ok: false, error: "Thread not found" });
      if (thread.isRunning) {
        return sendJson(res, 409, { ok: false, error: "ห้องนี้กำลังรันงานอยู่ กรุณารอให้เสร็จก่อนสลับไอดี" });
      }

      // If current sticky account is still usable & has an active Gemini chat URL, ask it to produce a lossless compact handoff!
      if (thread.activeAccountId && thread.activeTabUrl) {
        try {
          assertConcurrencyCapacity();
          const stickyCheckAcc = getAccount(thread.activeAccountId);
          if (stickyCheckAcc) {
            const checkingId = getActiveProfileCheck(stickyCheckAcc.profileDir);
            if (checkingId) throw makeProfileCheckBusyError(stickyCheckAcc, checkingId);
          }
          const acc = pickAvailableAccount(thread.activeAccountId);
          const task = createTask({
            title: `[Compact Handoff] ${thread.title}`,
            prompt: "Generate compact handoff summary for account switch.",
            accountId: acc.id,
            threadId,
            resumeTabUrl: thread.activeTabUrl,
            isHandoffCompact: true,
            notifyTelegram: false,
            headless: acc.headless,
            maxRetries: 0,
          });
          const fullPrompt = buildCompactHandoffPrompt({ taskId: task.taskId });
          updateTask(task.taskId, { dispatchedPrompt: fullPrompt });
          appendThreadMessage(threadId, {
            role: "system",
            text: `กำลังให้ ${acc.id} สรุปบริบท (Compact Handoff) จากแชทเดิมก่อนสลับไปไอดีใหม่...`,
          });
          spawnRunnerForTask(task.taskId);
          sendJson(res, 200, { ok: true, mode: "compact_dispatched", taskId: task.taskId, accountId: acc.id });
          return;
        } catch {
          // Old account not usable (cooldown/busy/needs_auth) -> fall through to immediate switch
        }
      }

      // Immediate switch fallback (will use local rolling_summary + recent turns on next send)
      const candidates = listAccounts()
        .filter((a) => a.id !== thread.activeAccountId && a.status === "idle")
        .sort((a, b) => (a.usage?.currentUsedPct ?? 50) - (b.usage?.currentUsedPct ?? 50));
      const nextAcc = candidates[0] || null;
      updateThreadMeta(threadId, {
        activeAccountId: nextAcc ? nextAcc.id : null,
        activeTabUrl: null,
      });
      appendThreadMessage(threadId, {
        role: "system",
        text: nextAcc
          ? `สลับไอดีเป็น ${nextAcc.id} แล้ว (ข้อความถัดไปจะส่งต่อบริบทล่าสุดให้อัตโนมัติ)`
          : `ปลดล็อกไอดีเดิมแล้ว (ข้อความถัดไปจะเลือกไอดีที่ว่างพร้อมส่งต่อบริบทให้อัตโนมัติ)`,
      });
      sendJson(res, 200, { ok: true, mode: "immediate_switch", nextAccountId: nextAcc?.id || null });
      return;
    }

    const sendMatch = pathname.match(/^\/api\/threads\/([^/]+)\/send$/);
    if (req.method === "POST" && sendMatch) {
      const threadId = decodeURIComponent(sendMatch[1]);
      const body = await readBody(req);
      const prompt = String(body.prompt || "").trim();
      if (!prompt) return sendJson(res, 400, { ok: false, error: "Missing prompt" });

      reconcileStaleTasks();

      // Per-ID Cluster Routing: try local first when preferred/sticky is locally ready or local wins quota;
      // otherwise seamlessly delegate execution for that specific accountId to an online peer node!
      const thBeforeSend = getThreadMeta(threadId);
      if (!thBeforeSend) return sendJson(res, 404, { ok: false, error: "Thread not found" });
      const requestedAccId = body.accountId ? sanitizeId(body.accountId) : null;
      const requestedAcc = requestedAccId ? getAccount(requestedAccId) : null;
      let effectiveMode = body.mode === "chat" ? "chat" : "work";
      if (requestedAcc && isChatOnlyAccountRecord(requestedAcc)) {
        effectiveMode = "chat";
      }

      let acquired = null;
      let remoteTarget = null;
      let localErr = null;

      // Case A: explicit accountId requested, NOT locally eligible, but an online peer has it idle!
      if (requestedAccId && requestedAcc && (!isAccountLocallyEligible(requestedAcc) || Boolean(getActiveProfileCheck(requestedAcc.profileDir)))) {
        const peerCandidates = findOnlineRemotePeersForAccount(requestedAcc);
        if (peerCandidates.length > 0) {
          remoteTarget = peerCandidates[0];
        }
      }

      // Case B: Auto mode — compare all (accountId, node) pairs across local + online peers
      if (!remoteTarget && !requestedAccId) {
        const requireMcp = effectiveMode !== "chat";
        const localEligible = listAccounts()
          .filter(
            (a) =>
              isAccountLocallyEligible(a) &&
              (!requireMcp || !isChatOnlyAccountRecord(a)) &&
              !getActiveProfileCheck(a.profileDir) &&
              listRunningAccountsForProfileDir(a.profileDir, a.id).length === 0
          )
          .sort((a, b) => {
            if (effectiveMode === "chat") {
              const aChatOnly = isChatOnlyAccountRecord(a) ? 0 : 1;
              const bChatOnly = isChatOnlyAccountRecord(b) ? 0 : 1;
              if (aChatOnly !== bChatOnly) return aChatOnly - bChatOnly;
            }
            return (a.usage?.currentUsedPct ?? 50) - (b.usage?.currentUsedPct ?? 50);
          });
        const hasStickyLocal =
          thBeforeSend.activeAccountId &&
          localEligible.some((a) => a.id === thBeforeSend.activeAccountId);
        if (!hasStickyLocal) {
          // 1) If sticky account is idle on an online peer, keep the SAME account seamlessly on that peer!
          const stickyAcc = thBeforeSend.activeAccountId ? getAccount(thBeforeSend.activeAccountId) : null;
          if (stickyAcc && (!requireMcp || !isChatOnlyAccountRecord(stickyAcc))) {
            const stickyPeers = findOnlineRemotePeersForAccount(stickyAcc);
            if (stickyPeers.length > 0) {
              remoteTarget = stickyPeers[0];
            }
          }
          // 2) Otherwise pick lowest-quota (account, node) across the entire cluster (preferring local within 5%)
          if (!remoteTarget) {
            const remotePool = listClusterRemoteCandidates([], Date.now(), effectiveMode);
            if (remotePool.length > 0) {
              const bestLocalPct = localEligible.length
                ? (typeof localEligible[0].usage?.currentUsedPct === "number" ? localEligible[0].usage.currentUsedPct : 50)
                : Infinity;
              if (remotePool[0].currentUsedPct + 5 < bestLocalPct) {
                remoteTarget = remotePool[0];
              }
            }
          }
        }
      }

      if (!remoteTarget) {
        try {
          assertConcurrencyCapacity();
          let effectivePreferredId = body.accountId || null;
          if (requestedAcc) {
            const checkingId = getActiveProfileCheck(requestedAcc.profileDir);
            if (checkingId) throw makeProfileCheckBusyError(requestedAcc, checkingId);
          } else if (activeProfileChecks.size > 0) {
            const checkedIds = new Set(getAccountIdsUnderProfileCheck());
            const requireMcp = effectiveMode !== "chat";
            const uncheckedLocal = listAccounts()
              .filter(
                (a) =>
                  !checkedIds.has(a.id) &&
                  isAccountLocallyEligible(a) &&
                  (!requireMcp || !isChatOnlyAccountRecord(a)) &&
                  listRunningAccountsForProfileDir(a.profileDir, a.id).length === 0
              )
              .sort((a, b) => {
                if (effectiveMode === "chat") {
                  const aChatOnly = isChatOnlyAccountRecord(a) ? 0 : 1;
                  const bChatOnly = isChatOnlyAccountRecord(b) ? 0 : 1;
                  if (aChatOnly !== bChatOnly) return aChatOnly - bChatOnly;
                }
                return (a.usage?.currentUsedPct ?? 50) - (b.usage?.currentUsedPct ?? 50);
              });
            const stickyIsChecked = Boolean(thBeforeSend.activeAccountId && checkedIds.has(thBeforeSend.activeAccountId));
            if (stickyIsChecked || !thBeforeSend.activeAccountId) {
              if (uncheckedLocal.length > 0) {
                effectivePreferredId = uncheckedLocal[0].id;
              } else {
                const blockedAcc =
                  (stickyIsChecked ? getAccount(thBeforeSend.activeAccountId) : null) ||
                  listAccounts().find((a) => checkedIds.has(a.id) && (!requireMcp || !isChatOnlyAccountRecord(a)));
                if (blockedAcc) {
                  throw makeProfileCheckBusyError(blockedAcc, getActiveProfileCheck(blockedAcc.profileDir));
                }
              }
            }
          }
          acquired = acquireAccountForThread(threadId, {
            preferredAccountId: effectivePreferredId,
            mode: effectiveMode,
          });
        } catch (err) {
          localErr = err;
          // Final fallback: if local acquisition failed (e.g. local accounts all needs_auth/busy/cooldown),
          // try routing to an online peer node!
          if (requestedAcc) {
            const peerCandidates = findOnlineRemotePeersForAccount(requestedAcc);
            if (peerCandidates.length > 0) remoteTarget = peerCandidates[0];
          } else {
            const remotePool = listClusterRemoteCandidates([], Date.now(), effectiveMode);
            if (remotePool.length > 0) remoteTarget = remotePool[0];
          }
          if (!remoteTarget) {
            if (requestedAcc) {
              const busyNodes = Object.entries(requestedAcc.nodeStates || {})
                .filter(([, ns]) => ns?.status === "busy")
                .map(([node]) => node);
              if (busyNodes.length > 0) {
                const busyErr = new Error(
                  `ไอดี "${requestedAcc.id}" กำลังรันงานอื่นอยู่บนเครื่อง ${busyNodes.join(", ")} (รอสักครู่หรือเลือก Auto / ไอดีอื่น)`
                );
                busyErr.statusCode = 409;
                throw busyErr;
              }
            }
            throw localErr;
          }
        }
      }

      const account = acquired ? acquired.account : remoteTarget.account;
      const prevAccountId = acquired ? acquired.prevAccountId : (thBeforeSend.activeAccountId || null);
      const mode =
        effectiveMode === "chat" || isChatOnlyAccountRecord(account)
          ? "chat"
          : "work";
      const selectedModel = typeof body.selectedModel === "string" && body.selectedModel.trim() ? body.selectedModel.trim().slice(0, 80) : null;
      const thinkingEffort =
        mode === "chat" && (account.provider || "gemini_web") === "gemini_web"
          ? normalizeThinkingEffort(body.thinkingEffort)
          : null;
      const hasPrior = acquired ? acquired.hasPrior : (thBeforeSend.messageCount || 0) > 0;
      const prevMode = hasPrior ? (thBeforeSend.activeMode || "work") : null;
      const switchedAccount = acquired
        ? acquired.switchedAccount
        : Boolean(prevAccountId && prevAccountId !== account.id);
      const switchedMode = Boolean(hasPrior && prevMode && prevMode !== mode);
      const rawCandidateTabUrl = acquired
        ? acquired.resumeTabUrl
        : (!switchedAccount ? (thBeforeSend.activeTabUrl || null) : null);
      const resumeTabUrl = (switchedAccount || switchedMode) ? null : rawCandidateTabUrl;
      const resumedSameChat = Boolean(resumeTabUrl);

      // Resolve validated local attachment paths (must live inside uploads dir)
      const uploadsDir = path.resolve(getUploadsDir());
      const rawAtts = Array.isArray(body.attachments) ? body.attachments : [];
      const cleanAttachments = [];
      const attachmentPaths = [];
      for (const a of rawAtts) {
        if (!a?.storedName) continue;
        const safe = path.basename(String(a.storedName));
        const abs = path.resolve(uploadsDir, safe);
        if (abs.startsWith(uploadsDir) && fs.existsSync(abs)) {
          cleanAttachments.push({
            id: a.id || safe,
            name: String(a.name || safe),
            storedName: safe,
            mimeType: String(a.mimeType || "application/octet-stream"),
            size: Number(a.size) || 0,
            url: `/api/uploads/${safe}`,
          });
          attachmentPaths.push(abs);
        }
      }

      // Only inject handoff context (and carry over recent images/files) when switching account, switching mode, OR starting a fresh Gemini tab!
      // On same-account same-mode sticky continuation (resumedSameChat === true), Gemini Web already has the full history.
      let handoffContext = "";
      const needsHandoff = switchedAccount || switchedMode || (hasPrior && !resumedSameChat);
      if (needsHandoff) {
        handoffContext = buildThreadHandoffContext(threadId);
        // Carry over up to 3 recent uploaded/generated files & images from this room so the new chat/account sees them too
        const priorNames = collectThreadHandoffAttachments(threadId, { maxFiles: 3 });
        const existingSet = new Set(attachmentPaths.map((p) => path.basename(p)));
        const carryPaths = [];
        for (const fname of priorNames) {
          if (existingSet.has(fname)) continue;
          const abs = path.resolve(uploadsDir, fname);
          if (!abs.startsWith(uploadsDir)) continue;
          if (!fs.existsSync(abs)) {
            for (const peerBase of PEERS) {
              try {
                const pr = await fetch(`${peerBase}/api/uploads/${encodeURIComponent(fname)}`, {
                  headers: { "x-workers-token": SHARED_TOKEN },
                  signal: AbortSignal.timeout(8_000),
                });
                if (pr.ok) {
                  fs.writeFileSync(abs, Buffer.from(await pr.arrayBuffer()));
                  break;
                }
              } catch {
                // try next peer
              }
            }
          }
          if (fs.existsSync(abs)) {
            existingSet.add(fname);
            carryPaths.push(abs);
          }
        }
        if (carryPaths.length > 0) {
          attachmentPaths.unshift(...carryPaths);
        }
      }
      if (switchedAccount) {
        updateThreadMeta(threadId, { activeAccountId: account.id, activeTabUrl: null, activeMode: mode });
        appendThreadMessage(threadId, {
          role: "system",
          text: `สลับไอดีอัตโนมัติ: ${prevAccountId} → ${account.id} (ไอดีเดิมไม่ว่าง/โควตาเต็ม) พร้อมส่งต่อบริบทและไฟล์/รูปล่าสุด`,
        });
      } else if (switchedMode) {
        updateThreadMeta(threadId, { activeAccountId: account.id, activeTabUrl: null, activeMode: mode });
        appendThreadMessage(threadId, {
          role: "system",
          text: `สลับโหมด: ${prevMode === "chat" ? "แชท" : "งาน"} → ${mode === "chat" ? "แชท" : "งาน"} (เปิดแชทใหม่บน Gemini พร้อมส่งต่อบริบทและไฟล์/รูปล่าสุด)`,
        });
      } else if (hasPrior && !resumedSameChat) {
        updateThreadMeta(threadId, { activeAccountId: account.id, activeMode: mode });
      } else if (!prevAccountId) {
        updateThreadMeta(threadId, { activeAccountId: account.id, activeMode: mode });
      } else {
        updateThreadMeta(threadId, { activeMode: mode });
      }

      const thMetaForSend = getThreadMeta(threadId);
      const effectiveSessionId =
        (typeof body.nomsodSessionId === "string" && body.nomsodSessionId.trim()) ||
        thMetaForSend?.linkedSessionId ||
        null;

      const task = createTask({
        title: prompt.slice(0, 80),
        prompt,
        accountId: account.id,
        threadId,
        resumeTabUrl,
        attachments: attachmentPaths,
        mentionNomsod: mode !== "chat",
        nomsodSessionId: effectiveSessionId,
        selectedModel,
        thinkingEffort,
        headless: account.headless,
      });

      const fullPrompt = buildWorkerPrompt({
        taskId: task.taskId,
        prompt,
        handoffContext,
        nomsodSessionId: effectiveSessionId,
        mode,
      });
      updateTask(task.taskId, { dispatchedPrompt: fullPrompt });

      appendThreadMessage(threadId, { role: "user", text: prompt, attachments: cleanAttachments });
      appendThreadMessage(threadId, {
        role: "assistant",
        taskId: task.taskId,
        accountId: account.id,
        accountEmail: account.email || "",
        status: "running",
        text: "",
        artifactPaths: [],
        tabUrl: resumeTabUrl || null,
      });

      if (remoteTarget) {
        const remoteDispatched = await dispatchToRemotePeer({
          peerBaseUrl: remoteTarget.peerBaseUrl,
          peerNode: remoteTarget.peerNode,
          accountId: account.id,
          prompt,
          handoffContext,
          mode,
          selectedModel,
          thinkingEffort,
          resumeTabUrl,
          nomsodSessionId: effectiveSessionId,
          title: prompt.slice(0, 80),
          attachmentPaths,
        });
        updateTask(
          task.taskId,
          { resultSource: `remote:${remoteTarget.peerNode}:${remoteDispatched.remoteTaskId}` },
          `Delegated to ${remoteTarget.peerNode} (remote task ${remoteDispatched.remoteTaskId})`
        );
        startRemoteTaskPolling({
          localTaskId: task.taskId,
          peerBaseUrl: remoteTarget.peerBaseUrl,
          peerNode: remoteTarget.peerNode,
          remoteTaskId: remoteDispatched.remoteTaskId,
        });
        sendJson(res, 200, {
          ok: true,
          taskId: task.taskId,
          assignedAccountId: account.id,
          executedOnNode: remoteTarget.peerNode,
          resumedSameChat: false,
          switchedAccount,
        });
        return;
      }

      spawnRunnerForTask(task.taskId);
      sendJson(res, 200, {
        ok: true,
        taskId: task.taskId,
        assignedAccountId: account.id,
        executedOnNode: getLocalNodeName(),
        resumedSameChat,
        switchedAccount,
      });
      return;
    }

    const moveProfileDirSafe = (srcDir, dstDir) => {
      if (!srcDir || !dstDir || path.resolve(srcDir) === path.resolve(dstDir)) return;
      if (!fs.existsSync(srcDir)) return;
      if (fs.existsSync(dstDir)) {
        fs.rmSync(dstDir, { recursive: true, force: true });
      }
      fs.mkdirSync(path.dirname(dstDir), { recursive: true });
      try {
        fs.renameSync(srcDir, dstDir);
      } catch {
        fs.cpSync(srcDir, dstDir, { recursive: true });
        fs.rmSync(srcDir, { recursive: true, force: true });
      }
    };

    const bindProfileToDetectedEmail = ({ sourceProfileDir, sourceAccountId, detectedEmail, usage }) => {
      const emailLower = String(detectedEmail || "").trim().toLowerCase();
      if (!emailLower) {
        if (sourceAccountId && usage) {
          recordAccountUsage(sourceAccountId, usage);
          return { accountId: sourceAccountId, ok: true, detectedEmail: null, routedTo: sourceAccountId, error: null };
        }
        return { accountId: sourceAccountId || null, ok: false, detectedEmail: null, error: "ไม่พบอีเมลที่ล็อกอินในหน้า Gemini" };
      }

      const allAccounts = listAccounts();
      let targetAcc = allAccounts.find((a) => String(a.email || "").trim().toLowerCase() === emailLower);

      // Same card as expected -> normal usage update
      if (targetAcc && sourceAccountId && targetAcc.id === sourceAccountId) {
        recordAccountUsage(targetAcc.id, usage);
        return { accountId: targetAcc.id, ok: true, detectedEmail: emailLower, routedTo: targetAcc.id, error: null };
      }

      // Matched a different existing card -> auto-move profile into that card (zero re-login!)
      if (targetAcc) {
        if (targetAcc.status === "busy") {
          return {
            accountId: targetAcc.id,
            ok: false,
            detectedEmail: emailLower,
            error: `บัญชี ${targetAcc.id} กำลังรันงานอยู่บนเครื่องนี้ กรุณารอให้งานเสร็จก่อน`,
          };
        }
        moveProfileDirSafe(sourceProfileDir, targetAcc.profileDir);
        if (sourceAccountId && sourceAccountId !== targetAcc.id) {
          const srcAcc = getAccount(sourceAccountId);
          if (srcAcc) {
            fs.mkdirSync(srcAcc.profileDir, { recursive: true });
            setAccountState(srcAcc.id, { status: "needs_auth", lastError: null, clearUsage: true });
          }
        }
        recordAccountUsage(targetAcc.id, usage);
        return {
          accountId: targetAcc.id,
          ok: true,
          detectedEmail: emailLower,
          routedTo: targetAcc.id,
          autoMovedFrom: sourceAccountId || "smart-login",
          error: null,
        };
      }

      // Brand-new email not in cluster yet -> auto-create card & bind profile
      const baseId = sanitizeId(emailLower.split("@")[0], "worker");
      let newId = baseId;
      let suffix = 2;
      while (getAccount(newId)) {
        newId = `${baseId}-${suffix++}`;
      }
      const created = upsertAccount({ id: newId, email: emailLower, status: "idle", role: "pool" });
      moveProfileDirSafe(sourceProfileDir, created.profileDir);
      if (sourceAccountId) {
        const srcAcc = getAccount(sourceAccountId);
        if (srcAcc) {
          fs.mkdirSync(srcAcc.profileDir, { recursive: true });
          setAccountState(srcAcc.id, { status: "needs_auth", lastError: null, clearUsage: true });
        }
      }
      recordAccountUsage(created.id, usage);
      return {
        accountId: created.id,
        ok: true,
        detectedEmail: emailLower,
        routedTo: created.id,
        createdNew: true,
        error: null,
      };
    };

    const verifyAccountQuotaAndEmail = async (acc) => {
      const busyOnProfile = listRunningAccountsForProfileDir(acc.profileDir);
      if (busyOnProfile.length > 0) {
        return {
          accountId: acc.id,
          ok: false,
          busy: true,
          error: `Shared profile "${acc.profileName}" is busy (${busyOnProfile.join(", ")})`,
        };
      }
      const profileKey = canonicalProfileDir(acc.profileDir);
      const existingCheck = profileKey ? activeProfileChecks.get(profileKey) : null;
      if (existingCheck) {
        return {
          accountId: acc.id,
          ok: false,
          busy: true,
          error: `Shared profile "${acc.profileName}" is already checking quota (${existingCheck})`,
        };
      }
      if (profileKey) activeProfileChecks.set(profileKey, acc.id);
      try {
        const r = await checkGeminiUsage({
          profileDir: acc.profileDir,
          headless: acc.headless,
          provider: acc.provider || "gemini_web",
          startUrl: acc.startUrl || "",
        });
        if (r.needsAuth) {
          setAccountState(acc.id, { status: "needs_auth", lastError: r.error });
          return { accountId: acc.id, ok: false, error: r.error || "Sign-in required" };
        }
        if (r.ok && r.usage) {
          if (r.detectedEmail && acc.provider !== "gemini_enterprise" && acc.provider !== "aipass") {
            return bindProfileToDetectedEmail({
              sourceProfileDir: acc.profileDir,
              sourceAccountId: acc.id,
              detectedEmail: r.detectedEmail,
              usage: r.usage,
            });
          }
          recordAccountUsage(acc.id, r.usage);
          if (acc.status === "needs_auth") {
            setAccountState(acc.id, { status: "idle", lastError: null });
          }
        }
        return { accountId: acc.id, ok: r.ok, detectedEmail: r.detectedEmail || null, error: r.error || null };
      } finally {
        if (profileKey && activeProfileChecks.get(profileKey) === acc.id) {
          activeProfileChecks.delete(profileKey);
        }
      }
    };

    if (req.method === "POST" && pathname === "/api/smart-login") {
      const tempName = `gw-login-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
      const tempDir = path.join(getProfilesBaseDir(), tempName);
      fs.mkdirSync(tempDir, { recursive: true });
      const launched = await launchProfileBrowser({ profileDir: tempDir, headless: false, detach: true });
      if (launched.child && typeof launched.child.once === "function") {
        launched.child.once("exit", () => {
          setTimeout(async () => {
            try {
              const r = await checkGeminiUsage({ profileDir: tempDir, headless: true });
              if (r.ok && r.usage && r.detectedEmail) {
                bindProfileToDetectedEmail({
                  sourceProfileDir: tempDir,
                  sourceAccountId: null,
                  detectedEmail: r.detectedEmail,
                  usage: r.usage,
                });
                void syncClusterRegistryWithPeers();
              }
            } catch {
              // ignore background smart-login errors
            } finally {
              try {
                if (fs.existsSync(tempDir)) {
                  fs.rmSync(tempDir, { recursive: true, force: true });
                }
              } catch {
                // ignore cleanup errors
              }
            }
          }, 1500);
        });
      }
      sendJson(res, 200, { ok: true, pid: launched.pid });
      return;
    }

    if (req.method === "POST" && pathname === "/api/quota-check") {
      const body = await readBody(req);
      const targets = body.accountId
        ? [getAccount(body.accountId)].filter(Boolean)
        : listAccounts().filter((a) => a.status !== "busy");
      if (body.accountId && targets[0]?.status === "busy") {
        return sendJson(res, 409, { ok: false, error: `Account "${targets[0].id}" is currently busy` });
      }
      const results = [];
      for (const acc of targets) {
        try {
          results.push(await verifyAccountQuotaAndEmail(acc));
        } catch (err) {
          results.push({ accountId: acc.id, ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      }
      void syncClusterRegistryWithPeers();
      sendJson(res, 200, { ok: true, results });
      return;
    }

    if (req.method === "POST" && pathname === "/api/takeover") {
      const body = await readBody(req);
      const acc = getAccount(body.accountId);
      if (!acc) return sendJson(res, 404, { ok: false, error: "Account not found" });
      const busyOnProfile = listRunningAccountsForProfileDir(acc.profileDir);
      if (busyOnProfile.length > 0) {
        return sendJson(res, 409, {
          ok: false,
          error: `Cannot start Takeover Login while shared profile "${acc.profileName}" is busy (${busyOnProfile.join(", ")})`,
        });
      }
      const checkingId = getActiveProfileCheck(acc.profileDir);
      if (checkingId) {
        return sendJson(res, 409, {
          ok: false,
          error: `Cannot start Takeover Login while shared profile "${acc.profileName}" is checking quota (${checkingId})`,
        });
      }
      const safeStartUrl = sanitizeWorkerStartUrl(acc.startUrl);
      const takeoverUrl =
        safeStartUrl ||
        (acc.provider === "gemini_enterprise" ? "https://de.aipass.net/ge/open" : "") ||
        (acc.provider === "aipass" ? "https://de.aipass.net/chat" : "");
      const launched = await launchProfileBrowser({
        profileDir: acc.profileDir,
        headless: false,
        detach: true,
        ...(takeoverUrl ? { url: takeoverUrl } : {}),
      });
      if (launched.child && typeof launched.child.once === "function") {
        launched.child.once("exit", () => {
          setTimeout(async () => {
            try {
              const latest = getAccount(acc.id);
              if (!latest || listRunningAccountsForProfileDir(latest.profileDir).length > 0) return;
              const primaryRes = await verifyAccountQuotaAndEmail(latest);
              if (primaryRes?.ok) {
                const sharedTarget = canonicalProfileDir(latest.profileDir);
                const siblingIds = listAccounts()
                  .filter(
                    (s) =>
                      s.id !== latest.id &&
                      s.status === "needs_auth" &&
                      canonicalProfileDir(s.profileDir) === sharedTarget
                  )
                  .map((s) => s.id);
                for (const sibId of siblingIds) {
                  if (listRunningAccountsForProfileDir(latest.profileDir).length > 0) break;
                  const freshSib = getAccount(sibId);
                  if (!freshSib || freshSib.status !== "needs_auth") continue;
                  await verifyAccountQuotaAndEmail(freshSib).catch(() => {});
                }
              }
              void syncClusterRegistryWithPeers();
            } catch {
              // ignore background post-takeover check errors
            }
          }, 1500);
        });
      }
      sendJson(res, 200, { ok: true, pid: launched.pid });
      return;
    }

    if (req.method === "POST" && pathname === "/api/account-status") {
      const body = await readBody(req);
      const updated = upsertAccount({
        id: body.accountId,
        email: body.email,
        profileName: typeof body.profileName === "string" && body.profileName.trim() ? body.profileName.trim() : undefined,
        status: body.status,
        role: body.role,
        provider: body.provider,
        supportsMcp: typeof body.supportsMcp === "boolean" ? body.supportsMcp : undefined,
        startUrl: typeof body.startUrl === "string" ? body.startUrl : undefined,
        note: typeof body.note === "string" ? body.note : undefined,
      });
      void syncClusterRegistryWithPeers();
      sendJson(res, 200, { ok: true, account: updated });
      return;
    }

    if (req.method === "POST" && pathname === "/api/dispatch") {
      const body = await readBody(req);
      const prompt = String(body.prompt || "").trim();
      if (!prompt) return sendJson(res, 400, { ok: false, error: "Missing prompt" });
      reconcileStaleTasks();
      assertConcurrencyCapacity();
      const explicitDispatchAcc = body.accountId ? getAccount(sanitizeId(body.accountId)) : null;
      if (explicitDispatchAcc) {
        const checkingId = getActiveProfileCheck(explicitDispatchAcc.profileDir);
        if (checkingId) throw makeProfileCheckBusyError(explicitDispatchAcc, checkingId);
      }
      const account = pickAvailableAccount(body.accountId, body.accountId ? [] : getAccountIdsUnderProfileCheck());
      const task = createTask({
        prompt,
        accountId: account.id,
        controllerEmail: body.controllerEmail,
        nomsodSessionId: body.nomsodSessionId || null,
        headless: account.headless,
      });
      const fullPrompt = buildWorkerPrompt({
        taskId: task.taskId,
        prompt,
        nomsodSessionId: body.nomsodSessionId || null,
      });
      updateTask(task.taskId, { dispatchedPrompt: fullPrompt });
      spawnRunnerForTask(task.taskId);
      sendJson(res, 200, { ok: true, taskId: task.taskId, assignedAccountId: account.id });
      return;
    }

    if (req.method === "POST" && pathname === "/api/cancel") {
      const body = await readBody(req);
      const raw = getTaskRaw(body.taskId);
      if (!raw) return sendJson(res, 404, { ok: false, error: "Task not found" });
      const remoteRef = remoteTaskMap.get(body.taskId);
      if (remoteRef) {
        remoteTaskMap.delete(body.taskId);
        void fetch(`${remoteRef.peerBaseUrl}/api/cluster/tasks/${encodeURIComponent(remoteRef.remoteTaskId)}/cancel`, {
          method: "POST",
          headers: { "x-workers-token": SHARED_TOKEN },
          signal: AbortSignal.timeout(5_000),
        }).catch(() => {});
      }
      if (raw.chromePid) killPidTree(raw.chromePid);
      if (raw.runnerPid) killPidTree(raw.runnerPid);
      updateTask(body.taskId, {
        status: "cancelled",
        error: "Cancelled from dashboard",
        chromePid: null,
        completedAt: new Date().toISOString(),
      });
      if (raw.assignedAccountId) setAccountState(raw.assignedAccountId, { status: "idle" });
      sendJson(res, 200, { ok: true });
      return;
    }

    sendJson(res, 404, { ok: false, error: "Not found" });
  } catch (err) {
    const code = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
    sendJson(res, code, { ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

function resolveClusterRegistryPeers() {
  const raw = [
    process.env.NOMSOD_WORKERS_PEERS || "",
    process.env.NOMSOD_WORKERS_DASHBOARD_FALLBACK_URL || "",
    process.env.NOMSOD_WORKERS_DASHBOARD_URL || "",
  ].join(",");
  const localIps = new Set(["127.0.0.1", "localhost", "::1", "0.0.0.0"]);
  try {
    for (const ifaces of Object.values(os.networkInterfaces() || {})) {
      for (const iface of ifaces || []) {
        if (iface?.address) localIps.add(iface.address);
      }
    }
  } catch {
    // ignore
  }
  const out = new Set();
  for (const token of raw.split(/[;,\s]+/)) {
    const trimmed = token.trim().replace(/\/+$/, "");
    if (!trimmed) continue;
    try {
      const u = new URL(trimmed);
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      if (localIps.has(u.hostname)) continue;
      out.add(`${u.protocol}//${u.host}`);
    } catch {
      // ignore invalid URL
    }
  }
  return Array.from(out);
}

let registrySyncInFlight = false;
async function syncClusterRegistryWithPeers() {
  if (registrySyncInFlight) return;
  const peers = resolveClusterRegistryPeers();
  if (!peers.length) return;
  registrySyncInFlight = true;
  try {
    const localExport = exportAccountRegistry();
    for (const peerBase of peers) {
      let peerHostNode = null;
      try {
        const pullRes = await fetch(`${peerBase}/api/cluster/registry`, {
          headers: { "x-workers-token": SHARED_TOKEN },
          signal: AbortSignal.timeout(6_000),
        });
        if (pullRes.ok) {
          const remote = await pullRes.json();
          if (remote?.ok && Array.isArray(remote.accounts)) {
            peerHostNode = remote.hostNode || null;
            if (peerHostNode) {
              peerDirectory.set(peerHostNode, {
                baseUrl: peerBase,
                hostNode: peerHostNode,
                online: true,
                lastSeenAt: Date.now(),
              });
            }
            mergeAccountRegistry(remote.accounts, { remoteNodeName: remote.hostNode });
          }
        }
      } catch {
        // mark any known peer at this baseUrl as offline
        for (const [k, v] of peerDirectory.entries()) {
          if (v.baseUrl === peerBase) {
            peerDirectory.set(k, { ...v, online: false });
          }
        }
      }
      try {
        await fetch(`${peerBase}/api/cluster/registry/merge`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-workers-token": SHARED_TOKEN,
          },
          body: JSON.stringify(localExport),
          signal: AbortSignal.timeout(6_000),
        });
      } catch {
        // peer may be offline; ignore
      }
    }
  } finally {
    registrySyncInFlight = false;
  }
  resumeOrphanedRemoteTasks();
  void syncClusterThreadsWithPeers();
}

function resumeOrphanedRemoteTasks() {
  try {
    for (const row of listRunningRemoteTasks()) {
      if (remoteTaskMap.has(row.taskId)) continue;
      const m = String(row.resultSource || "").match(/^remote:([^:]+):([^:]+)$/);
      if (!m) continue;
      const [, peerNode, remoteTaskId] = m;
      const peer = peerDirectory.get(peerNode);
      if (!peer?.online || !peer.baseUrl) continue;
      startRemoteTaskPolling({
        localTaskId: row.taskId,
        peerBaseUrl: peer.baseUrl,
        peerNode,
        remoteTaskId,
      });
    }
  } catch {
    // ignore
  }
}

let threadsSyncInFlight = false;
async function syncClusterThreadsWithPeers() {
  if (threadsSyncInFlight) return;
  const peers = resolveClusterRegistryPeers();
  if (!peers.length) return;
  threadsSyncInFlight = true;
  try {
    for (const peerBase of peers) {
      try {
        const pullRes = await fetch(`${peerBase}/api/cluster/threads`, {
          headers: { "x-workers-token": SHARED_TOKEN },
          signal: AbortSignal.timeout(10_000),
        });
        if (pullRes.ok) {
          const remote = await pullRes.json();
          if (remote?.ok && Array.isArray(remote.threads)) {
            mergeThreadsSnapshot(remote);
          }
        }
      } catch {
        // peer may be offline; ignore
      }
      try {
        const localSnapshot = exportThreadsSnapshot();
        await fetch(`${peerBase}/api/cluster/threads/merge`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-workers-token": SHARED_TOKEN,
          },
          body: JSON.stringify(localSnapshot),
          signal: AbortSignal.timeout(10_000),
        });
      } catch {
        // peer may be offline; ignore
      }
    }
  } finally {
    threadsSyncInFlight = false;
  }
}

const QUOTA_STALE_MS = Math.max(
  3 * 60_000,
  Number(process.env.NOMSOD_WORKERS_QUOTA_POLL_MS || 15 * 60_000),
);
let autoQuotaInFlight = false;

async function autoRefreshStaleQuotas() {
  if (autoQuotaInFlight) return;
  autoQuotaInFlight = true;
  try {
    reconcileStaleTasks();
    const candidates = listAccounts().filter(
      (a) => a.status === "idle" || (a.status === "cooldown" && !a.manualCooldown),
    );
    let checkedAny = false;
    for (const acc of candidates) {
      const checkedAtMs = acc.usage?.checkedAt ? Date.parse(acc.usage.checkedAt) : NaN;
      const resetAtMs = acc.usage?.currentResetAt ? Date.parse(acc.usage.currentResetAt) : NaN;
      const resetPassed =
        Number.isFinite(resetAtMs) &&
        resetAtMs <= Date.now() &&
        typeof acc.usage?.currentUsedPct === "number" &&
        acc.usage.currentUsedPct > 0;
      const isStale = !Number.isFinite(checkedAtMs) || Date.now() - checkedAtMs >= QUOTA_STALE_MS;
      if (!isStale && !resetPassed) continue;

      const latest = getAccount(acc.id);
      if (!latest || latest.status === "busy" || latest.status === "needs_auth") continue;
      if (listRunningAccountsForProfileDir(latest.profileDir).length > 0) continue;
      const profileKey = canonicalProfileDir(latest.profileDir);
      if (profileKey && activeProfileChecks.has(profileKey)) continue;
      if (profileKey) activeProfileChecks.set(profileKey, latest.id);
      try {
        const r = await checkGeminiUsage({
          profileDir: latest.profileDir,
          headless: latest.headless,
          provider: latest.provider || "gemini_web",
          startUrl: latest.startUrl || "",
        });
        if (r.needsAuth) {
          setAccountState(latest.id, { status: "needs_auth", lastError: r.error });
        } else if (r.ok && r.usage) {
          recordAccountUsage(latest.id, r.usage);
        }
        checkedAny = true;
      } catch {
        // ignore transient headless check failures during background poll
      } finally {
        if (profileKey && activeProfileChecks.get(profileKey) === latest.id) {
          activeProfileChecks.delete(profileKey);
        }
      }
    }
    if (checkedAny) {
      void syncClusterRegistryWithPeers();
    }
  } finally {
    autoQuotaInFlight = false;
  }
}

server.listen(PORT, HOST, () => {
  console.log(`Nomsod Gemini Workers Dashboard listening at http://${HOST}:${PORT}`);
  const initialSync = setTimeout(() => void syncClusterRegistryWithPeers(), 5_000);
  initialSync.unref();
  const periodicSync = setInterval(() => void syncClusterRegistryWithPeers(), 30_000);
  periodicSync.unref();
  const initialQuotaPoll = setTimeout(() => void autoRefreshStaleQuotas(), 25_000);
  initialQuotaPoll.unref();
  const periodicQuotaPoll = setInterval(() => void autoRefreshStaleQuotas(), 2 * 60_000);
  periodicQuotaPoll.unref();
});

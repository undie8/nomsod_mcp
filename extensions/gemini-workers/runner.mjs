#!/usr/bin/env node
/**
 * Detached per-task Gemini Web worker runner.
 * Spawned by server.mjs / dashboard.mjs so background tasks survive restarts.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runGeminiWebWorker } from "./cdp-driver.mjs";
import {
  addTaskEvent,
  appendThreadMessage,
  buildSharedWorkerPrompt,
  buildThreadHandoffContext,
  countRunningTasksForAccount,
  getAccount,
  getLatestThreadMessageSeq,
  getLogsDir,
  getTaskCompact,
  getTaskRaw,
  getThreadMeta,
  getUploadsDir,
  ingestTaskImages,
  isChatOnlyAccount as checkIsChatOnlyAccount,
  listAccounts,
  pickAvailableAccount,
  recordAccountUsage,
  setAccountState,
  updateTask,
  updateThreadMeta,
} from "./store.mjs";

const __filename = fileURLToPath(import.meta.url);
const DEFAULT_COOLDOWN_MINUTES = 180;
const taskId = process.argv[2];

async function notifyTelegramIfConfigured(text) {
  const token = process.env.TELEGRAM_NOMSOD_BOT_TOKEN?.trim();
  const chatId = process.env.TELEGRAM_CHAT_ID?.trim();
  if (!token || !chatId) return false;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: String(text).slice(0, 3900),
        disable_web_page_preview: true,
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function notifyCoreRelay({ title, summary, sessionId = null, accountEmail = null }) {
  const key = process.env.NOMSOD_CONTROL_KEY?.trim();
  if (!key) return false;
  const gwPort = Number(process.env.NOMSOD_GATEWAY_PORT || 3219);
  const port = Number(process.env.NOMSOD_CONTROL_PORT || gwPort + 2);
  const url = `http://127.0.0.1:${port}/relays/send`;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-nomsod-control-key": key,
      },
      body: JSON.stringify({
        title: String(title || "Nomsod Worker").slice(0, 160),
        summary: String(summary || "").slice(0, 3500),
        ...(sessionId ? { sessionId } : {}),
        ...(accountEmail ? { accountEmail } : {}),
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return false;
    const data = await res.json().catch(() => null);
    return Boolean(data && data.ok === true);
  } catch {
    return false;
  }
}

async function notifyUserEvent({ title, text, sessionId = null, accountEmail = null }) {
  const relayed = await notifyCoreRelay({
    title,
    summary: text,
    sessionId,
    accountEmail,
  });
  if (relayed) return true;
  return notifyTelegramIfConfigured(text);
}

function buildFailoverPrompt({ taskId: tid, prompt, handoffContext = "", nomsodSessionId = null, mode = "work" }) {
  return buildSharedWorkerPrompt({ taskId: tid, prompt, handoffContext, nomsodSessionId, mode });
}

function extFromMime(mime) {
  const m = String(mime || "").toLowerCase();
  if (m.includes("jpeg") || m.includes("jpg")) return ".jpg";
  if (m.includes("webp")) return ".webp";
  if (m.includes("gif")) return ".gif";
  return ".png";
}

function saveExtractedImages(tid, images) {
  if (!Array.isArray(images) || images.length === 0) {
    return { markdownBlock: "", mdByIndex: [], savedPaths: [], urls: [] };
  }
  const uploadsDir = getUploadsDir();
  const mdLines = [];
  const mdByIndex = [];
  const savedPaths = [];
  const urls = [];
  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    if (!img?.dataBase64) {
      mdByIndex[i] = "";
      continue;
    }
    try {
      const buf = Buffer.from(String(img.dataBase64), "base64");
      if (buf.length < 1024 || buf.length > 20 * 1024 * 1024) {
        mdByIndex[i] = "";
        continue;
      }
      const ext = extFromMime(img.mimeType);
      const storedName = `gen_${tid}_${i}${ext}`;
      const absPath = path.join(uploadsDir, storedName);
      fs.writeFileSync(absPath, buf);
      const url = `/api/uploads/${storedName}`;
      const alt = String(img.alt || "Generated image").replace(/[\[\]()\r\n]/g, " ").trim() || "Generated image";
      const md = `![${alt}](${url})`;
      mdLines.push(md);
      mdByIndex[i] = md;
      savedPaths.push(absPath);
      urls.push(url);
    } catch {
      mdByIndex[i] = "";
    }
  }
  return {
    markdownBlock: mdLines.join("\n\n"),
    mdByIndex,
    savedPaths,
    urls,
  };
}

function mergeOrderedAnswerWithImages(rawAnswer, savedImgs) {
  let text = String(rawAnswer || "").trim();
  const usedIndices = new Set();
  if (text.includes("[[NOMSOD_IMG:")) {
    text = text.replace(/\[\[NOMSOD_IMG:(\d+)\]\]/g, (_, idxStr) => {
      const idx = Number(idxStr);
      usedIndices.add(idx);
      return savedImgs.mdByIndex[idx] || "";
    });
  }
  const remaining = savedImgs.mdByIndex
    .map((md, idx) => (md && !usedIndices.has(idx) ? md : ""))
    .filter(Boolean);
  if (remaining.length > 0) {
    // If Gemini output had no placeholder tokens, place unreferenced images before text if text starts with follow-up prompt, otherwise append
    text = [text, ...remaining].filter(Boolean).join("\n\n");
  }
  return text.replace(/\n{3,}/g, "\n\n").trim();
}

function appendWorkerHistory(entry) {
  try {
    const histFile = path.join(getLogsDir(), "worker-history.jsonl");
    fs.appendFileSync(histFile, `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    // ignore logging failure
  }
}

function tryAutoFailover(currentTask, reason) {
  if (currentTask.isHandoffCompact) return null;
  const attempt = Number(currentTask.attempt) || 1;
  const maxRetries = Number(currentTask.maxRetries ?? 2);
  if (attempt > maxRetries) return null;

  const tried = Array.isArray(currentTask.triedAccountIds)
    ? [...currentTask.triedAccountIds]
    : [currentTask.assignedAccountId];

  let nextAcc;
  try {
    const excludeIds = [...tried];
    if (currentTask.controllerAccountId) excludeIds.push(currentTask.controllerAccountId);
    const excludeEmails = currentTask.controllerEmail ? [currentTask.controllerEmail] : [];
    const currentAcc = getAccount(currentTask.assignedAccountId);
    const currentProvider = currentAcc?.provider || "gemini_web";
    const failoverMode =
      currentTask.mentionNomsod === false || checkIsChatOnlyAccount(currentAcc) ? "chat" : "work";
    const requiredProvider =
      currentTask.selectedModel || currentTask.thinkingEffort || currentProvider !== "gemini_web" ? currentProvider : null;
    nextAcc = pickAvailableAccount(null, excludeIds, {
      excludeEmails,
      mode: failoverMode,
      requiredProvider,
    });
  } catch {
    return null;
  }

  tried.push(nextAcc.id);
  let handoff = "";
  if (currentTask.threadId) {
    handoff = buildThreadHandoffContext(currentTask.threadId, {
      excludeTaskId: currentTask.taskId,
    });
    updateThreadMeta(currentTask.threadId, {
      activeAccountId: nextAcc.id,
      activeTabUrl: null,
    });
    appendThreadMessage(currentTask.threadId, {
      role: "system",
      text: `สลับไอดีอัตโนมัติ: ${currentTask.assignedAccountId} → ${nextAcc.id} (${reason}) พร้อมส่งต่อบริบทล่าสุด`,
    });
  }

  const effectiveSessionId =
    currentTask.nomsodSessionId ||
    (currentTask.threadId ? getThreadMeta(currentTask.threadId)?.linkedSessionId || null : null);

  const nextDispatchedPrompt = buildFailoverPrompt({
    taskId: currentTask.taskId,
    prompt: currentTask.prompt,
    handoffContext: handoff,
    nomsodSessionId: effectiveSessionId,
    mode: currentTask.mentionNomsod === false ? "chat" : "work",
  });

  updateTask(
    currentTask.taskId,
    {
      status: "running",
      assignedAccountId: nextAcc.id,
      resumeTabUrl: null,
      dispatchedPrompt: nextDispatchedPrompt,
      triedAccountIds: tried,
      attempt: attempt + 1,
      chromePid: null,
      error: null,
      completedAt: null,
      startedAt: new Date().toISOString(),
    },
    `Auto-failover (attempt ${attempt + 1}) -> "${nextAcc.id}" (${nextAcc.email}) after: ${reason}`
  );

  const child = spawn(process.execPath, [__filename, currentTask.taskId], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  updateTask(currentTask.taskId, { runnerPid: child.pid || null });
  return nextAcc;
}

function finalizeCompactHandoff(currentTask, summaryText) {
  if (!currentTask.threadId) return;
  const cleanSummary = String(summaryText || "").trim();
  const latestSeq = getLatestThreadMessageSeq(currentTask.threadId);
  const oldAccId = currentTask.assignedAccountId;

  // Pick next best idle worker (without marking it busy) to become the new active account for this room
  const candidates = listAccounts()
    .filter((a) => a.id !== oldAccId && a.status === "idle")
    .sort((a, b) => {
      const ca = typeof a.usage?.currentUsedPct === "number" ? a.usage.currentUsedPct : 50;
      const cb = typeof b.usage?.currentUsedPct === "number" ? b.usage.currentUsedPct : 50;
      return ca - cb;
    });
  const nextAcc = candidates[0] || null;

  updateThreadMeta(currentTask.threadId, {
    rollingSummary: cleanSummary,
    summaryUptoSeq: latestSeq,
    activeAccountId: nextAcc ? nextAcc.id : null,
    activeTabUrl: null,
  });

  appendThreadMessage(currentTask.threadId, {
    role: "system",
    text: nextAcc
      ? `สรุปบริบท (Compact) จาก ${oldAccId} เรียบร้อยแล้ว → พร้อมสลับไปไอดี ${nextAcc.id} ในข้อความถัดไป`
      : `สรุปบริบท (Compact) จาก ${oldAccId} เรียบร้อยแล้ว (ข้อความถัดไปจะเปิดแชทใหม่บนไอดีที่ว่างพร้อมบริบทที่สรุปไว้)`,
  });
}

if (!taskId) {
  process.stderr.write("Usage: node runner.mjs <taskId>\n");
  process.exit(1);
}

const logFile = path.join(getLogsDir(), `${taskId}.log`);

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    fs.appendFileSync(logFile, line, "utf8");
  } catch {
    // ignore
  }
}

const task = getTaskRaw(taskId);
if (!task) {
  log(`Task not found: ${taskId}`);
  process.exit(1);
}
const account = getAccount(task.assignedAccountId);
if (!account) {
  updateTask(taskId, {
    status: "failed",
    error: `Assigned account "${task.assignedAccountId}" not found`,
    completedAt: new Date().toISOString(),
  });
  process.exit(1);
}

const fullPrompt = task.dispatchedPrompt || task.prompt;
const ac = new AbortController();
process.on("SIGTERM", () => ac.abort());
process.on("SIGINT", () => ac.abort());

const isExternallyCompleted = () => {
  const latest = getTaskCompact(taskId);
  return Boolean(
    latest &&
      latest.resultSource === "mcp_report" &&
      (latest.status === "done" || latest.status === "blocked" || latest.status === "failed")
  );
};

function releaseAccountAfterBrowserClosed(usage, lastError = null) {
  if (usage) {
    recordAccountUsage(account.id, usage);
  }
  const latestAcc = getAccount(account.id);
  if (!latestAcc || latestAcc.status === "cooldown" || latestAcc.status === "needs_auth") {
    return;
  }
  const curPct = typeof usage?.currentUsedPct === "number" ? usage.currentUsedPct : 0;
  const wkPct = typeof usage?.weeklyUsedPct === "number" ? usage.weeklyUsedPct : 0;
  if (curPct < 95 && wkPct < 98 && countRunningTasksForAccount(account.id, taskId) === 0) {
    setAccountState(account.id, { status: "idle", lastError });
  }
}

const runStartedMs = Date.now();
const isChatOnlyAccount = checkIsChatOnlyAccount(account);
const taskMode = task.mentionNomsod === false || isChatOnlyAccount ? "chat" : "work";
const hostNodeName = process.env.NOMSOD_NODE_NAME?.trim() || os.hostname();

log(
  `Starting runner PID=${process.pid} for task=${taskId} account=${account.id} provider=${account.provider || "gemini_web"} mode=${taskMode}${task.thinkingEffort ? ` effort=${task.thinkingEffort}` : ""} headless=${task.headless} resume=${Boolean(task.resumeTabUrl)} attachments=${task.attachments?.length || 0}`
);

try {
  const res = await runGeminiWebWorker({
    profileDir: account.profileDir,
    provider: account.provider || "gemini_web",
    startUrl: account.startUrl || "",
    prompt: fullPrompt,
    resumeTabUrl: task.resumeTabUrl || null,
    attachments: task.attachments || [],
    headless: task.headless,
    timeoutSec: task.timeoutSec,
    mentionChip: taskMode === "chat" ? null : "Nomsod Mcp",
    tasksMode: taskMode !== "chat",
    selectedModel: task.selectedModel || null,
    thinkingEffort:
      taskMode === "chat" && (account.provider || "gemini_web") === "gemini_web"
        ? task.thinkingEffort || null
        : null,
    signal: ac.signal,
    isExternallyCompleted,
    onBrowserLaunched: (chromePid) => {
      updateTask(taskId, { chromePid: Number.isInteger(chromePid) ? chromePid : null });
    },
    onEvent: (type, msg) => {
      log(`[${type}] ${msg}`);
      addTaskEvent(taskId, type, msg);
    },
  });

  // At this exact point, runGeminiWebWorker's finally { await browser.close() } has completed!
  updateTask(taskId, { chromePid: null });
  const durationMs = Date.now() - runStartedMs;
  const savedImgs = saveExtractedImages(taskId, res.images);
  if (savedImgs.urls.length > 0) {
    log(`Captured ${savedImgs.urls.length} inline image(s): ${savedImgs.urls.join(", ")}`);
    addTaskEvent(taskId, "images_captured", `Captured ${savedImgs.urls.length} inline image(s) from Gemini response`);
  }
  log(
    `Runner finished outcome=${res.outcome} durationMs=${durationMs} bin=${res.isHeadlessShell ? "chrome-headless-shell" : "chrome"} autoApproved=${res.autoApprovedPermissions?.length || 0} images=${savedImgs.urls.length} tabUrl=${res.tabUrl || ""} err=${res.error || ""}`
  );
  if (res.usage) {
    log(`Updated usage: current=${res.usage.currentUsedPct}% weekly=${res.usage.weeklyUsedPct}%`);
  }
  const now = new Date().toISOString();

  // Persist newly discovered models for this account even if quota page wasn't parsed
  if (!res.usage && Array.isArray(res.availableModels) && res.availableModels.length > 0) {
    recordAccountUsage(account.id, {
      availableModels: res.availableModels,
      currentModel: res.currentModel || null,
    });
  }

  appendWorkerHistory({
    ts: now,
    taskId,
    threadId: task.threadId || null,
    title: task.title || "",
    hostNode: hostNodeName,
    accountId: account.id,
    accountEmail: account.email || null,
    mode: taskMode,
    selectedModel: task.selectedModel || null,
    currentModel: res.currentModel || null,
    thinkingEffort: task.thinkingEffort || null,
    currentEffort: res.currentEffort || null,
    browserBin: res.browserBin ? path.basename(res.browserBin) : null,
    isHeadlessShell: Boolean(res.isHeadlessShell),
    headless: Boolean(task.headless),
    resumed: Boolean(task.resumeTabUrl),
    outcome: res.outcome,
    durationMs,
    autoApprovedCount: res.autoApprovedPermissions?.length || 0,
    autoApprovedTools: (res.autoApprovedPermissions || []).map((p) => p.context || p.label).slice(0, 10),
    extractedImagesCount: savedImgs.urls.length,
    answerLength: (res.answer || "").length,
    usage: res.usage ? { currentUsedPct: res.usage.currentUsedPct, weeklyUsedPct: res.usage.weeklyUsedPct } : null,
    tabUrl: res.tabUrl || null,
    error: res.error || null,
    logFile: `${taskId}.log`,
  });

  if (res.outcome === "reported" || isExternallyCompleted()) {
    const latestBefore = getTaskCompact(taskId);
    const patchReported = { tabUrl: res.tabUrl || null };
    if (
      savedImgs.markdownBlock &&
      latestBefore &&
      !String(latestBefore.resultSummary || "").includes("/api/uploads/gen_") &&
      !String(latestBefore.resultSummary || "").includes("/api/uploads/art_")
    ) {
      patchReported.resultSummary = [savedImgs.markdownBlock, String(latestBefore.resultSummary || "").trim()]
        .filter(Boolean)
        .join("\n\n");
    } else if (latestBefore && !String(latestBefore.resultSummary || "").includes("/api/uploads/")) {
      const ingestRes = await ingestTaskImages(
        taskId,
        latestBefore.resultSummary || "",
        latestBefore.artifactPaths || [],
        {
          onWarn: (msg) => {
            log(`[artifact_warn] ${msg}`);
            addTaskEvent(taskId, "artifact_warn", msg);
          },
        }
      );
      if (ingestRes.ingested.length > 0) {
        log(`Ingested ${ingestRes.ingested.length} image(s) after report: ${ingestRes.ingested.map((x) => x.url).join(", ")}`);
        addTaskEvent(taskId, "images_ingested", `Ingested ${ingestRes.ingested.length} image(s) post-report`);
        patchReported.resultSummary = ingestRes.summary;
      }
    }
    updateTask(taskId, patchReported);
    releaseAccountAfterBrowserClosed(res.usage, null);
    const latest = getTaskCompact(taskId);
    if (task.isHandoffCompact && latest?.resultSummary) {
      finalizeCompactHandoff(task, latest.resultSummary);
    }
    if (task.notifyTelegram !== false && !task.isHandoffCompact && latest) {
      const usageLine = res.usage ? `\nโควตา ${account.id}: รอบนี้ ${res.usage.currentUsedPct ?? "?"}% | สัปดาห์ ${res.usage.weeklyUsedPct ?? "?"}%` : "";
      const effSessionId = task.nomsodSessionId || (task.threadId ? getThreadMeta(task.threadId)?.linkedSessionId || null : null);
      await notifyUserEvent({
        title: `✅ Worker เสร็จแล้ว: ${latest.title}`,
        text: `✅ Nomsod Worker เสร็จแล้ว (${latest.status})\nงาน: ${latest.title}\nTask: ${taskId} (${account.email || account.id})${usageLine}\n\n${(latest.resultSummary || "").slice(0, 1200)}`,
        sessionId: effSessionId,
        accountEmail: account.email || null,
      });
    }
    process.exit(0);
  }

  if (res.outcome === "dom_done") {
    let finalAnswer = mergeOrderedAnswerWithImages(res.answer, savedImgs);
    if (finalAnswer && !finalAnswer.includes("/api/uploads/")) {
      const ingestRes = await ingestTaskImages(taskId, finalAnswer, [], {
        onWarn: (msg) => {
          log(`[artifact_warn] ${msg}`);
          addTaskEvent(taskId, "artifact_warn", msg);
        },
      });
      if (ingestRes.ingested.length > 0) {
        log(`Ingested ${ingestRes.ingested.length} preview image(s) in DOM fallback: ${ingestRes.ingested.map((x) => x.url).join(", ")}`);
        addTaskEvent(taskId, "images_ingested", `Ingested ${ingestRes.ingested.length} preview image(s) from DOM fallback`);
        finalAnswer = ingestRes.summary;
      }
    }
    // Final guard against narrow race with worker_task_report
    if (!isExternallyCompleted()) {
      updateTask(
        taskId,
        {
          status: "done",
          resultSummary: finalAnswer || "(Worker finished without text output)",
          resultSource: "dom_fallback",
          tabUrl: res.tabUrl || null,
          completedAt: now,
        },
        "Completed via DOM fallback extraction"
      );
    }
    releaseAccountAfterBrowserClosed(res.usage, null);
    if (task.isHandoffCompact && finalAnswer) {
      finalizeCompactHandoff(task, finalAnswer);
    }
    if (task.notifyTelegram !== false && !task.isHandoffCompact) {
      const effSessionId = task.nomsodSessionId || (task.threadId ? getThreadMeta(task.threadId)?.linkedSessionId || null : null);
      await notifyUserEvent({
        title: `✅ Worker เสร็จแล้ว: ${task.title}`,
        text: `✅ Nomsod Worker เสร็จแล้ว (DOM fallback)\nงาน: ${task.title}\nTask: ${taskId} (${account.email || account.id})\n\n${(finalAnswer || "").slice(0, 1200)}`,
        sessionId: effSessionId,
        accountEmail: account.email || null,
      });
    }
    process.exit(0);
  }

  if (res.outcome === "quota_limited") {
    if (res.usage) recordAccountUsage(account.id, res.usage);
    const exactReset = res.usage?.currentResetAt || res.usage?.weeklyResetAt;
    const parsedResetMs = exactReset ? Date.parse(exactReset) : NaN;
    const until = Number.isFinite(parsedResetMs)
      ? new Date(parsedResetMs + 60_000).toISOString()
      : new Date(Date.now() + DEFAULT_COOLDOWN_MINUTES * 60_000).toISOString();
    setAccountState(account.id, {
      status: "cooldown",
      cooldownUntil: until,
      manualCooldown: false,
      lastError: res.error || "Quota limit detected",
    });
    const failoverAcc = tryAutoFailover(task, `quota_limited on ${account.id}`);
    if (failoverAcc) {
      log(`Failover dispatched to ${failoverAcc.id}`);
      process.exit(0);
    }
    updateTask(
      taskId,
      {
        status: "failed",
        error: res.error || "Quota limit detected",
        tabUrl: res.tabUrl || null,
        completedAt: now,
      },
      `Account "${account.id}" hit quota limit; cooled down until ${until}`
    );
    if (task.notifyTelegram !== false) {
      const effSessionId = task.nomsodSessionId || (task.threadId ? getThreadMeta(task.threadId)?.linkedSessionId || null : null);
      await notifyUserEvent({
        title: `⚠️ Worker ติดโควตา (Needs You): ${task.title}`,
        text: `⚠️ Nomsod Worker ติดโควตา (${account.email || account.id})\nงาน: ${task.title}\nTask: ${taskId}\nรีเซ็ต: ${until}\nไม่มีไอดีสำรองว่างใน Pool`,
        sessionId: effSessionId,
        accountEmail: account.email || null,
      });
    }
    process.exit(0);
  }

  if (res.outcome === "needs_auth") {
    setAccountState(account.id, {
      status: "needs_auth",
      lastError: res.error || "Sign-in required",
    });
    const failoverAcc = tryAutoFailover(task, `needs_auth on ${account.id}`);
    if (failoverAcc) {
      log(`Failover dispatched to ${failoverAcc.id}`);
      process.exit(0);
    }
    updateTask(
      taskId,
      {
        status: "blocked",
        error: res.error || "Sign-in required",
        tabUrl: res.tabUrl || null,
        completedAt: now,
      },
      `Account "${account.id}" requires manual sign-in (worker_account_takeover)`
    );
    if (task.notifyTelegram !== false) {
      const effSessionId = task.nomsodSessionId || (task.threadId ? getThreadMeta(task.threadId)?.linkedSessionId || null : null);
      await notifyUserEvent({
        title: `🔐 Worker ต้องล็อกอินใหม่ (Needs You): ${task.title}`,
        text: `🔐 Nomsod Worker ต้องล็อกอินใหม่ (${account.email || account.id})\nงาน: ${task.title}\nTask: ${taskId}\nใช้ worker_account_takeover เพื่อเข้าสู่ระบบใหม่`,
        sessionId: effSessionId,
        accountEmail: account.email || null,
      });
    }
    process.exit(0);
  }

  if (res.outcome === "cancelled") {
    updateTask(
      taskId,
      {
        status: "cancelled",
        error: res.error || "Cancelled",
        tabUrl: res.tabUrl || null,
        completedAt: now,
      },
      "Task cancelled"
    );
    releaseAccountAfterBrowserClosed(res.usage, null);
    process.exit(0);
  }

  // Timeout or transient failed -> release account & attempt failover when retryable!
  releaseAccountAfterBrowserClosed(res.usage, res.error || res.outcome);
  const failoverAcc = res.noFailover
    ? null
    : tryAutoFailover(task, `${res.outcome} on ${account.id}`);
  if (failoverAcc) {
    log(`Failover dispatched to ${failoverAcc.id} after ${res.outcome}`);
    process.exit(0);
  }

  updateTask(
    taskId,
    {
      status: "failed",
      error: res.error || `Worker ended with outcome: ${res.outcome}`,
      tabUrl: res.tabUrl || null,
      completedAt: now,
    },
    res.error || `Worker failed (${res.outcome})`
  );
  if (task.notifyTelegram !== false) {
    const effSessionId = task.nomsodSessionId || (task.threadId ? getThreadMeta(task.threadId)?.linkedSessionId || null : null);
    await notifyUserEvent({
      title: `❌ Worker ล้มเหลว (Needs You): ${task.title}`,
      text: `❌ Nomsod Worker ล้มเหลว (${account.email || account.id})\nงาน: ${task.title}\nTask: ${taskId}\nสาเหตุ: ${res.error || res.outcome}`,
      sessionId: effSessionId,
      accountEmail: account.email || null,
    });
  }
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  log(`Runner exception: ${msg}`);
  appendWorkerHistory({
    ts: new Date().toISOString(),
    taskId,
    threadId: task.threadId || null,
    title: task.title || "",
    hostNode: hostNodeName,
    accountId: account.id,
    accountEmail: account.email || null,
    mode: taskMode,
    headless: Boolean(task.headless),
    resumed: Boolean(task.resumeTabUrl),
    outcome: "exception",
    durationMs: Date.now() - runStartedMs,
    error: msg,
    logFile: `${taskId}.log`,
  });
  updateTask(taskId, { chromePid: null });
  setAccountState(account.id, { status: "idle", lastError: msg });

  const failoverAcc = tryAutoFailover(task, `runtime error on ${account.id}`);
  if (failoverAcc) {
    log(`Failover dispatched to ${failoverAcc.id} after exception`);
    process.exit(0);
  }

  updateTask(
    taskId,
    {
      status: "failed",
      error: msg,
      completedAt: new Date().toISOString(),
    },
    `Worker runtime error: ${msg}`
  );
  process.exit(1);
}

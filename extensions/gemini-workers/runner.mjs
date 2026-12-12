#!/usr/bin/env node
/**
 * Detached per-task Gemini Web worker runner.
 * Spawned by server.mjs so background tasks survive stdio MCP restarts.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runGeminiWebWorker } from "./cdp-driver.mjs";
import {
  addTaskEvent,
  getDataDir,
  getTaskCompact,
  loadState,
  pickAvailableAccount,
  recordAccountUsage,
  setAccountState,
  updateTask,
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

function tryAutoFailover(currentTask, reason) {
  const attempt = Number(currentTask.attempt) || 1;
  const maxRetries = Number(currentTask.maxRetries ?? 2);
  if (attempt > maxRetries) return null;

  const tried = Array.isArray(currentTask.triedAccountIds)
    ? [...currentTask.triedAccountIds]
    : [currentTask.assignedAccountId];

  let nextAcc;
  try {
    nextAcc = pickAvailableAccount(null, tried);
  } catch {
    return null;
  }

  tried.push(nextAcc.id);
  updateTask(
    currentTask.taskId,
    {
      status: "running",
      assignedAccountId: nextAcc.id,
      triedAccountIds: tried,
      attempt: attempt + 1,
      error: null,
      completedAt: null,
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

if (!taskId) {
  process.stderr.write("Usage: node runner.mjs <taskId>\n");
  process.exit(1);
}

const logsDir = path.join(getDataDir(), "logs");
fs.mkdirSync(logsDir, { recursive: true });
const logFile = path.join(logsDir, `${taskId}.log`);

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    fs.appendFileSync(logFile, line, "utf8");
  } catch {
    // ignore
  }
}

const state = loadState();
const task = state.tasks[taskId];
if (!task) {
  log(`Task not found: ${taskId}`);
  process.exit(1);
}
const account = state.accounts[task.assignedAccountId];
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

log(`Starting runner PID=${process.pid} for task=${taskId} account=${account.id} headless=${task.headless}`);

try {
  const res = await runGeminiWebWorker({
    profileDir: account.profileDir,
    prompt: fullPrompt,
    headless: task.headless,
    timeoutSec: task.timeoutSec,
    signal: ac.signal,
    isExternallyCompleted,
    onEvent: (type, msg) => {
      log(`[${type}] ${msg}`);
      addTaskEvent(taskId, type, msg);
    },
  });

  log(`Runner finished outcome=${res.outcome} tabUrl=${res.tabUrl || ""} err=${res.error || ""}`);
  if (res.usage) {
    recordAccountUsage(account.id, res.usage);
    log(`Updated usage: current=${res.usage.currentUsedPct}% weekly=${res.usage.weeklyUsedPct}%`);
  }
  const now = new Date().toISOString();

  if (res.outcome === "reported" || isExternallyCompleted()) {
    updateTask(taskId, { tabUrl: res.tabUrl || null });
    if (!res.usage || (res.usage.currentUsedPct ?? 0) < 95) {
      setAccountState(account.id, { status: "idle", lastError: null });
    }
    const latest = getTaskCompact(taskId);
    if (task.notifyTelegram !== false && latest) {
      const usageLine = res.usage ? `\nโควตา ${account.id}: รอบนี้ ${res.usage.currentUsedPct ?? "?"}% | สัปดาห์ ${res.usage.weeklyUsedPct ?? "?"}%` : "";
      await notifyTelegramIfConfigured(
        `✅ Nomsod Worker เสร็จแล้ว (${latest.status})\nงาน: ${latest.title}\nTask: ${taskId} (${account.email || account.id})${usageLine}\n\n${(latest.resultSummary || "").slice(0, 1200)}`
      );
    }
    process.exit(0);
  }

  if (res.outcome === "dom_done") {
    updateTask(
      taskId,
      {
        status: "done",
        resultSummary: res.answer || "",
        resultSource: "dom_fallback",
        tabUrl: res.tabUrl || null,
        completedAt: now,
      },
      "Completed via DOM fallback extraction"
    );
    if (!res.usage || (res.usage.currentUsedPct ?? 0) < 95) {
      setAccountState(account.id, { status: "idle", lastError: null });
    }
    if (task.notifyTelegram !== false) {
      await notifyTelegramIfConfigured(
        `✅ Nomsod Worker เสร็จแล้ว (DOM fallback)\nงาน: ${task.title}\nTask: ${taskId} (${account.email || account.id})\n\n${(res.answer || "").slice(0, 1200)}`
      );
    }
    process.exit(0);
  }

  if (res.outcome === "quota_limited") {
    const exactReset = res.usage?.currentResetAt || res.usage?.weeklyResetAt;
    const until = exactReset
      ? new Date(Date.parse(exactReset) + 60_000).toISOString()
      : new Date(Date.now() + DEFAULT_COOLDOWN_MINUTES * 60_000).toISOString();
    setAccountState(account.id, {
      status: "cooldown",
      cooldownUntil: until,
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
      await notifyTelegramIfConfigured(
        `⚠️ Nomsod Worker ติดโควตา (${account.email || account.id})\nงาน: ${task.title}\nTask: ${taskId}\nรีเซ็ต: ${until}\nไม่มีไอดีสำรองว่างใน Pool`
      );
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
      await notifyTelegramIfConfigured(
        `🔐 Nomsod Worker ต้องล็อกอินใหม่ (${account.email || account.id})\nงาน: ${task.title}\nTask: ${taskId}\nใช้ worker_account_takeover เพื่อเข้าสู่ระบบใหม่`
      );
    }
    process.exit(0);
  }

  if (res.outcome === "cancelled") {
    setAccountState(account.id, { status: "idle" });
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
    process.exit(0);
  }

  setAccountState(account.id, { status: "idle", lastError: res.error || res.outcome });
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
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  log(`Runner exception: ${msg}`);
  setAccountState(account.id, { status: "idle", lastError: msg });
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

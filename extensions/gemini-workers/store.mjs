import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_SUMMARY_CHARS = 4000;
const MAX_EVENTS_PER_TASK = 100;
const MAX_TASKS_KEPT = 200;

export function getDataDir() {
  const override = process.env.NOMSOD_GEMINI_WORKERS_DIR?.trim();
  if (override) return path.resolve(override);
  const home = os.homedir();
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return path.join(base, "Nomsod MCP", "data", "gemini-workers");
  }
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "Nomsod MCP", "data", "gemini-workers");
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(home, ".local", "share"), "nomsod-mcp", "data", "gemini-workers");
}

export function getProfilesBaseDir() {
  const override = process.env.NOMSOD_BROWSER_PROFILES_DIR?.trim();
  if (override) return path.resolve(override);
  const home = os.homedir();
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return path.join(base, "Nomsod MCP", "browser-profiles");
  }
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "Nomsod MCP", "browser-profiles");
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(home, ".local", "share"), "nomsod-mcp", "browser-profiles");
}

export function getStatePath() {
  return path.join(getDataDir(), "state.json");
}

function emptyState() {
  return {
    version: 1,
    nextEventId: 1,
    accounts: {},
    tasks: {},
  };
}

export function loadState() {
  const filePath = getStatePath();
  if (!fs.existsSync(filePath)) return emptyState();
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return {
      version: 1,
      nextEventId: Number.isInteger(parsed?.nextEventId) ? parsed.nextEventId : 1,
      accounts: parsed?.accounts && typeof parsed.accounts === "object" ? parsed.accounts : {},
      tasks: parsed?.tasks && typeof parsed.tasks === "object" ? parsed.tasks : {},
    };
  } catch {
    return emptyState();
  }
}

export function saveState(state) {
  const dir = getDataDir();
  fs.mkdirSync(dir, { recursive: true });
  const filePath = getStatePath();
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf8");
  fs.renameSync(tmpPath, filePath);
}

export function mutateState(fn) {
  const state = loadState();
  const result = fn(state);
  saveState(state);
  return result;
}

export function sanitizeId(raw, fallback = "worker") {
  const clean = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return clean || fallback;
}

export function upsertAccount({
  id,
  email,
  profileName,
  role,
  headless,
  status,
  cooldownMinutes,
  note,
}) {
  return mutateState((state) => {
    const accountId = sanitizeId(id || (email ? email.split("@")[0] : ""), "worker");
    const existing = state.accounts[accountId] || {};
    const now = new Date().toISOString();
    const resolvedProfile = sanitizeId(profileName || existing.profileName || `gw-${accountId}`, `gw-${accountId}`);
    const resolvedRole = ["worker", "controller", "both"].includes(role)
      ? role
      : existing.role || "worker";
    let cooldownUntil = existing.cooldownUntil ?? null;
    if (typeof cooldownMinutes === "number") {
      cooldownUntil =
        cooldownMinutes > 0
          ? new Date(Date.now() + cooldownMinutes * 60_000).toISOString()
          : null;
    } else if (status === "idle") {
      cooldownUntil = null;
    }

    const record = {
      id: accountId,
      email: typeof email === "string" && email.trim() ? email.trim() : existing.email || "",
      profileName: resolvedProfile,
      profileDir: path.join(getProfilesBaseDir(), resolvedProfile),
      role: resolvedRole,
      hostNode: os.hostname(),
      headless: typeof headless === "boolean" ? headless : (existing.headless ?? true),
      status: status || existing.status || "needs_auth",
      cooldownUntil,
      lastUsedAt: existing.lastUsedAt || null,
      lastError: status === "idle" ? null : (existing.lastError || null),
      note: typeof note === "string" ? note.trim() : (existing.note || ""),
      createdAt: existing.createdAt || now,
      updatedAt: now,
    };

    state.accounts[accountId] = record;
    return record;
  });
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function pickAvailableAccount(preferredAccountId, excludeIds = []) {
  const excluded = new Set((excludeIds || []).map((x) => sanitizeId(x)));
  return mutateState((state) => {
    const nowMs = Date.now();
    const accounts = Object.values(state.accounts);

    // Auto-expire finished cooldowns & stale reset windows.
    for (const acc of accounts) {
      if (acc.status === "cooldown" && acc.cooldownUntil) {
        const untilMs = Date.parse(acc.cooldownUntil);
        if (!Number.isFinite(untilMs) || untilMs <= nowMs) {
          acc.status = "idle";
          acc.cooldownUntil = null;
          if (acc.usage?.currentResetAt && Date.parse(acc.usage.currentResetAt) <= nowMs) {
            acc.usage.currentUsedPct = 0;
          }
          acc.updatedAt = new Date().toISOString();
        }
      }
    }

    let chosen = null;
    if (preferredAccountId) {
      const targetId = sanitizeId(preferredAccountId);
      const exact = state.accounts[targetId];
      if (!exact) {
        throw new Error(`Worker account "${preferredAccountId}" not found. Register it first via worker_account_upsert.`);
      }
      if (exact.status === "busy") {
        throw new Error(`Worker account "${exact.id}" is currently busy.`);
      }
      if (exact.status === "needs_auth") {
        throw new Error(`Worker account "${exact.id}" needs sign-in. Run worker_account_takeover(accountId="${exact.id}") first.`);
      }
      if (exact.status === "cooldown" && exact.cooldownUntil && Date.parse(exact.cooldownUntil) > nowMs) {
        throw new Error(`Worker account "${exact.id}" is in quota cooldown until ${exact.cooldownUntil}.`);
      }
      chosen = exact;
    } else {
      const idle = accounts.filter((a) => {
        if (a.status !== "idle") return false;
        if (a.role === "controller") return false;
        if (excluded.has(a.id)) return false;
        const curPct = typeof a.usage?.currentUsedPct === "number" ? a.usage.currentUsedPct : null;
        const wkPct = typeof a.usage?.weeklyUsedPct === "number" ? a.usage.weeklyUsedPct : null;
        if (curPct !== null && curPct >= 95) return false;
        if (wkPct !== null && wkPct >= 98) return false;
        return true;
      });
      if (!idle.length) {
        const summary = accounts.map((a) => `${a.id}:${a.status}`).join(", ") || "(no accounts registered)";
        throw new Error(`No idle Gemini Web worker accounts with remaining quota (${summary}).`);
      }
      // Smart quota-aware selection: lowest currentUsedPct -> lowest weeklyUsedPct -> LRU
      idle.sort((a, b) => {
        const ca = typeof a.usage?.currentUsedPct === "number" ? a.usage.currentUsedPct : 50;
        const cb = typeof b.usage?.currentUsedPct === "number" ? b.usage.currentUsedPct : 50;
        if (ca !== cb) return ca - cb;
        const wa = typeof a.usage?.weeklyUsedPct === "number" ? a.usage.weeklyUsedPct : 50;
        const wb = typeof b.usage?.weeklyUsedPct === "number" ? b.usage.weeklyUsedPct : 50;
        if (wa !== wb) return wa - wb;
        const ta = a.lastUsedAt ? Date.parse(a.lastUsedAt) : 0;
        const tb = b.lastUsedAt ? Date.parse(b.lastUsedAt) : 0;
        return ta - tb;
      });
      chosen = idle[0];
    }

    const now = new Date().toISOString();
    chosen.status = "busy";
    chosen.lastUsedAt = now;
    chosen.lastError = null;
    chosen.updatedAt = now;
    return { ...chosen };
  });
}

export function reconcileStaleTasks() {
  return mutateState((state) => {
    const nowMs = Date.now();
    const recovered = [];
    for (const task of Object.values(state.tasks)) {
      if (task.status !== "running") continue;
      const ageMs = nowMs - Date.parse(task.updatedAt || task.createdAt);
      const pidDead = task.runnerPid && ageMs > 5000 && !isProcessAlive(task.runnerPid);
      const timedOut = ageMs > ((Number(task.timeoutSec) || 300) + 45) * 1000;
      if (pidDead || timedOut) {
        const reason = pidDead
          ? `Runner process (PID ${task.runnerPid}) exited unexpectedly`
          : `Task exceeded timeout window (${task.timeoutSec}s)`;
        task.status = "failed";
        task.error = reason;
        task.completedAt = new Date().toISOString();
        task.updatedAt = task.completedAt;
        appendEvent(state, task, "reconciled", reason);
        const acc = state.accounts[task.assignedAccountId];
        if (acc && acc.status === "busy") {
          acc.status = "idle";
          acc.lastError = reason;
          acc.updatedAt = task.completedAt;
        }
        recovered.push({ taskId: task.taskId, reason });
      }
    }
    return recovered;
  });
}

export function setAccountState(accountId, patch) {
  return mutateState((state) => {
    const acc = state.accounts[accountId];
    if (!acc) return null;
    Object.assign(acc, patch, { updatedAt: new Date().toISOString() });
    return { ...acc };
  });
}

export function recordAccountUsage(accountId, usage) {
  if (!usage) return null;
  return mutateState((state) => {
    const acc = state.accounts[accountId];
    if (!acc) return null;
    acc.usage = usage;

    // Auto-set exact cooldown timer if usage reached limit threshold
    const nowMs = Date.now();
    if (typeof usage.weeklyUsedPct === "number" && usage.weeklyUsedPct >= 98) {
      acc.status = "cooldown";
      acc.cooldownUntil = usage.weeklyResetAt
        ? new Date(Date.parse(usage.weeklyResetAt) + 60_000).toISOString()
        : new Date(nowMs + 6 * 3600_000).toISOString();
    } else if (typeof usage.currentUsedPct === "number" && usage.currentUsedPct >= 95) {
      acc.status = "cooldown";
      acc.cooldownUntil = usage.currentResetAt
        ? new Date(Date.parse(usage.currentResetAt) + 60_000).toISOString()
        : new Date(nowMs + 3 * 3600_000).toISOString();
    } else if (acc.status === "cooldown") {
      acc.status = "idle";
      acc.cooldownUntil = null;
    }

    acc.updatedAt = new Date().toISOString();
    return { ...acc };
  });
}

function appendEvent(state, task, type, message, extra = {}) {
  const event = {
    eventId: state.nextEventId++,
    time: new Date().toISOString(),
    type,
    message: String(message || "").slice(0, 600),
    ...extra,
  };
  task.events.push(event);
  if (task.events.length > MAX_EVENTS_PER_TASK) {
    task.events.splice(0, task.events.length - MAX_EVENTS_PER_TASK);
  }
  task.lastEventId = event.eventId;
  return event;
}

export function createTask({
  title,
  prompt,
  accountId,
  controllerAccountId,
  controllerEmail,
  controllerChatUrl,
  wakeOnComplete = false,
  nomsodSessionId,
  headless,
  timeoutSec,
  maxRetries = 2,
  notifyTelegram = true,
}) {
  return mutateState((state) => {
    const taskId = `gw_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
    const now = new Date().toISOString();
    const ctrlId = controllerAccountId ? sanitizeId(controllerAccountId) : null;
    const ctrlRegistered = Boolean(ctrlId && state.accounts[ctrlId]);
    const task = {
      taskId,
      title: String(title || prompt || "").trim().slice(0, 120),
      prompt: String(prompt || "").trim(),
      assignedAccountId: accountId,
      controllerAccountId: ctrlId,
      controllerEmail: typeof controllerEmail === "string" && controllerEmail.trim() ? controllerEmail.trim() : null,
      controllerChatUrl: typeof controllerChatUrl === "string" && controllerChatUrl.trim() ? controllerChatUrl.trim() : null,
      wakeOnComplete: Boolean(wakeOnComplete),
      canAutoWakeController: Boolean(wakeOnComplete && ctrlRegistered && controllerChatUrl),
      triedAccountIds: [accountId],
      attempt: 1,
      maxRetries: Math.max(0, Math.min(Number(maxRetries) || 0, 5)),
      notifyTelegram: notifyTelegram !== false,
      nomsodSessionId: nomsodSessionId || null,
      headless: Boolean(headless),
      timeoutSec: Number(timeoutSec) || 300,
      status: "running",
      resultSummary: "",
      resultSource: null,
      artifactPaths: [],
      error: null,
      tabUrl: null,
      lastEventId: 0,
      events: [],
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    appendEvent(state, task, "dispatched", `Dispatched to worker account "${accountId}"`);
    state.tasks[taskId] = task;

    // Prune oldest tasks if exceeding cap.
    const ids = Object.keys(state.tasks);
    if (ids.length > MAX_TASKS_KEPT) {
      ids.sort((a, b) => Date.parse(state.tasks[a].createdAt) - Date.parse(state.tasks[b].createdAt));
      for (const oldId of ids.slice(0, ids.length - MAX_TASKS_KEPT)) {
        delete state.tasks[oldId];
      }
    }

    return { ...task };
  });
}

export function addTaskEvent(taskId, type, message, extra = {}) {
  return mutateState((state) => {
    const task = state.tasks[taskId];
    if (!task) return null;
    const ev = appendEvent(state, task, type, message, extra);
    task.updatedAt = new Date().toISOString();
    return ev;
  });
}

export function updateTask(taskId, patch, eventNote) {
  return mutateState((state) => {
    const task = state.tasks[taskId];
    if (!task) return null;
    if (typeof patch.resultSummary === "string" && patch.resultSummary.length > MAX_SUMMARY_CHARS) {
      patch = {
        ...patch,
        resultSummary: `${patch.resultSummary.slice(0, MAX_SUMMARY_CHARS)}\n...(truncated to prevent context bloat; save full output to a file and list it in artifactPaths)`,
      };
    }
    Object.assign(task, patch, { updatedAt: new Date().toISOString() });
    if (eventNote) {
      appendEvent(state, task, patch.status || "update", eventNote);
    }
    return { ...task };
  });
}

export function getTaskCompact(taskId, { afterEventId, includeEvents = false } = {}) {
  const state = loadState();
  const task = state.tasks[taskId];
  if (!task) return null;

  const out = {
    taskId: task.taskId,
    title: task.title,
    status: task.status,
    assignedAccountId: task.assignedAccountId,
    controllerAccountId: task.controllerAccountId || null,
    controllerEmail: task.controllerEmail || null,
    controllerChatUrl: task.controllerChatUrl || null,
    canAutoWakeController: Boolean(task.canAutoWakeController),
    nomsodSessionId: task.nomsodSessionId,
    resultSummary: task.resultSummary,
    resultSource: task.resultSource,
    artifactPaths: task.artifactPaths,
    error: task.error,
    tabUrl: task.tabUrl,
    lastEventId: task.lastEventId,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    completedAt: task.completedAt,
  };

  if (includeEvents || typeof afterEventId === "number") {
    const cursor = typeof afterEventId === "number" ? afterEventId : 0;
    out.events = task.events.filter((e) => e.eventId > cursor);
  }
  return out;
}

function minsUntil(iso, nowMs) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const diff = Math.round((ms - nowMs) / 60_000);
  return diff > 0 ? diff : 0;
}

export function getPoolBoard(limitTasks = 10) {
  const state = loadState();
  const nowMs = Date.now();
  const accounts = Object.values(state.accounts).map((a) => {
    let effectiveStatus = a.status;
    if (a.status === "cooldown" && a.cooldownUntil && Date.parse(a.cooldownUntil) <= nowMs) {
      effectiveStatus = "idle";
    }
    const u = a.usage || null;
    return {
      id: a.id,
      email: a.email,
      profileName: a.profileName,
      role: a.role || "worker",
      hostNode: a.hostNode,
      headless: a.headless,
      status: effectiveStatus,
      cooldownUntil: effectiveStatus === "cooldown" ? a.cooldownUntil : null,
      cooldownRemainingMin: effectiveStatus === "cooldown" ? minsUntil(a.cooldownUntil, nowMs) : null,
      usage: u
        ? {
            plan: u.plan,
            currentUsedPct: u.currentUsedPct,
            currentResetText: u.currentResetText,
            currentResetAt: u.currentResetAt,
            currentResetsInMin: minsUntil(u.currentResetAt, nowMs),
            weeklyUsedPct: u.weeklyUsedPct,
            weeklyResetText: u.weeklyResetText,
            weeklyResetAt: u.weeklyResetAt,
            weeklyResetsInMin: minsUntil(u.weeklyResetAt, nowMs),
            checkedAt: u.checkedAt,
          }
        : null,
      lastUsedAt: a.lastUsedAt,
      lastError: a.lastError,
      profileExists: fs.existsSync(a.profileDir),
    };
  });

  const tasks = Object.values(state.tasks)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, Math.max(1, Math.min(Number(limitTasks) || 10, 50)))
    .map((t) => ({
      taskId: t.taskId,
      title: t.title,
      status: t.status,
      assignedAccountId: t.assignedAccountId,
      controllerAccountId: t.controllerAccountId || null,
      controllerEmail: t.controllerEmail || null,
      resultSource: t.resultSource,
      resultSummary: t.resultSummary || "",
      error: t.error || null,
      tabUrl: t.tabUrl || null,
      hasSummary: Boolean(t.resultSummary),
      updatedAt: t.updatedAt,
    }));

  return {
    hostNode: os.hostname(),
    stateFile: getStatePath(),
    accounts,
    recentTasks: tasks,
  };
}

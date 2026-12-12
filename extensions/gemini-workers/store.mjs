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

export function pickAvailableAccount(preferredAccountId) {
  return mutateState((state) => {
    const nowMs = Date.now();
    const accounts = Object.values(state.accounts);

    // Auto-expire finished cooldowns.
    for (const acc of accounts) {
      if (acc.status === "cooldown" && acc.cooldownUntil) {
        const untilMs = Date.parse(acc.cooldownUntil);
        if (!Number.isFinite(untilMs) || untilMs <= nowMs) {
          acc.status = "idle";
          acc.cooldownUntil = null;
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
      const idle = accounts.filter((a) => a.status === "idle");
      if (!idle.length) {
        const summary = accounts.map((a) => `${a.id}:${a.status}`).join(", ") || "(no accounts registered)";
        throw new Error(`No idle Gemini Web worker accounts available (${summary}).`);
      }
      idle.sort((a, b) => {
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

export function setAccountState(accountId, patch) {
  return mutateState((state) => {
    const acc = state.accounts[accountId];
    if (!acc) return null;
    Object.assign(acc, patch, { updatedAt: new Date().toISOString() });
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
  nomsodSessionId,
  headless,
  timeoutSec,
}) {
  return mutateState((state) => {
    const taskId = `gw_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
    const now = new Date().toISOString();
    const task = {
      taskId,
      title: String(title || prompt || "").trim().slice(0, 120),
      prompt: String(prompt || "").trim(),
      assignedAccountId: accountId,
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

export function getPoolBoard(limitTasks = 10) {
  const state = loadState();
  const nowMs = Date.now();
  const accounts = Object.values(state.accounts).map((a) => {
    let effectiveStatus = a.status;
    if (a.status === "cooldown" && a.cooldownUntil && Date.parse(a.cooldownUntil) <= nowMs) {
      effectiveStatus = "idle";
    }
    return {
      id: a.id,
      email: a.email,
      profileName: a.profileName,
      hostNode: a.hostNode,
      headless: a.headless,
      status: effectiveStatus,
      cooldownUntil: effectiveStatus === "cooldown" ? a.cooldownUntil : null,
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
      resultSource: t.resultSource,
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

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const MAX_EVENTS_PER_TASK = 100;
const MAX_TASKS_KEPT = 300;
const VALID_NODE_STATUSES = new Set(["idle", "busy", "cooldown", "needs_auth", "error", "disabled"]);

export function getLocalNodeName() {
  const override = process.env.NOMSOD_NODE_NAME?.trim();
  return override || os.hostname();
}

function sanitizeNodeName(raw) {
  return String(raw || "")
    .trim()
    .replace(/[\r\n\t]+/g, " ")
    .slice(0, 80);
}

function normalizeNodeStateEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  const status = VALID_NODE_STATUSES.has(entry.status) ? entry.status : "needs_auth";
  return {
    status,
    cooldownUntil: typeof entry.cooldownUntil === "string" && entry.cooldownUntil ? entry.cooldownUntil : null,
    currentUsedPct: typeof entry.currentUsedPct === "number" ? entry.currentUsedPct : null,
    weeklyUsedPct: typeof entry.weeklyUsedPct === "number" ? entry.weeklyUsedPct : null,
    plan: typeof entry.plan === "string" && entry.plan ? entry.plan : null,
    lastUsedAt: typeof entry.lastUsedAt === "string" && entry.lastUsedAt ? entry.lastUsedAt : null,
    lastError: typeof entry.lastError === "string" && entry.lastError ? entry.lastError.slice(0, 240) : null,
    updatedAt: typeof entry.updatedAt === "string" && entry.updatedAt ? entry.updatedAt : new Date().toISOString(),
  };
}

function normalizeNodeStates(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, val] of Object.entries(raw)) {
    const node = sanitizeNodeName(key);
    if (!node) continue;
    const norm = normalizeNodeStateEntry(val);
    if (norm) out[node] = norm;
  }
  return out;
}

function buildLocalNodeSnapshot(acc, nowIso) {
  const status = acc.status || "needs_auth";
  const hasLocalAuth = status !== "needs_auth";
  return normalizeNodeStateEntry({
    status,
    cooldownUntil: hasLocalAuth ? (acc.cooldownUntil || null) : null,
    currentUsedPct: hasLocalAuth && typeof acc.usage?.currentUsedPct === "number" ? acc.usage.currentUsedPct : null,
    weeklyUsedPct: hasLocalAuth && typeof acc.usage?.weeklyUsedPct === "number" ? acc.usage.weeklyUsedPct : null,
    plan: hasLocalAuth ? (acc.usage?.plan || null) : null,
    lastUsedAt: acc.lastUsedAt || null,
    lastError: acc.lastError || null,
    updatedAt: nowIso || acc.updatedAt || new Date().toISOString(),
  });
}

function withUpdatedLocalNodeState(existingNodeStates, acc, nowIso) {
  const node = getLocalNodeName();
  const next = { ...normalizeNodeStates(existingNodeStates) };
  next[node] = buildLocalNodeSnapshot(acc, nowIso);
  return next;
}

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

export function getUploadsDir() {
  const dir = path.join(getDataDir(), "uploads");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getLogsDir() {
  const dir = path.join(getDataDir(), "logs");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getDbPath() {
  return path.join(getDataDir(), "workers.db");
}

export function getStatePath() {
  return getDbPath();
}

export function getLegacyJsonStatePath() {
  return path.join(getDataDir(), "state.json");
}

export function getOrCreateDashboardToken() {
  const envTok = process.env.NOMSOD_WORKERS_TOKEN?.trim();
  if (envTok) return envTok;
  const dir = getDataDir();
  fs.mkdirSync(dir, { recursive: true });
  const tokPath = path.join(dir, ".dashboard-token");
  if (fs.existsSync(tokPath)) {
    const existing = fs.readFileSync(tokPath, "utf8").trim();
    if (existing.length >= 16) return existing;
  }
  const generated = crypto.randomBytes(24).toString("hex");
  fs.writeFileSync(tokPath, generated + "\n", { encoding: "utf8", mode: 0o600 });
  return generated;
}

function safeJsonParse(raw, fallback) {
  if (!raw || typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function normalizeThinkingEffort(raw) {
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase();
  if (!norm) return null;
  if (norm === "low" || norm === "ต่ำ") return "low";
  if (norm === "medium" || norm === "med" || norm === "ปานกลาง") return "medium";
  if (norm === "high" || norm === "สูง") return "high";
  return null;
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

export function isGeminiThreadUrl(url) {
  if (typeof url !== "string") return false;
  const u = url.trim();
  return (
    /^https:\/\/gemini\.google\.com\/app\/[a-z0-9_-]+/i.test(u) ||
    /^https:\/\/vertexaisearch\.cloud\.google\/.*\/cid\/[a-z0-9-]+/i.test(u) ||
    (/^https:\/\/de\.aipass\.net\/chat\/[a-z0-9_-]+/i.test(u) && !/[?&]temporary-chat=true\b/i.test(u))
  );
}

const SPECIALIZED_PROVIDERS = new Set(["gemini_enterprise", "aipass"]);
const ALLOWED_START_URL_HOSTS = new Set([
  "vertexaisearch.cloud.google",
  "de.aipass.net",
  "gemini.google.com",
]);

export function isSpecializedProvider(provider) {
  return SPECIALIZED_PROVIDERS.has(provider);
}

export function isChatOnlyAccount(acc) {
  return Boolean(acc && (acc.supportsMcp === false || isSpecializedProvider(acc.provider)));
}

export function canonicalProfileDir(profileDir) {
  if (!profileDir || typeof profileDir !== "string") return "";
  const resolved = path.resolve(profileDir);
  return process.platform === "win32" || process.platform === "darwin"
    ? resolved.toLowerCase()
    : resolved;
}

export function sanitizeWorkerStartUrl(url) {
  if (typeof url !== "string") return "";
  const trimmed = url.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return "";
    if (!ALLOWED_START_URL_HOSTS.has(parsed.hostname.toLowerCase())) return "";
    return parsed.toString();
  } catch {
    return "";
  }
}

export function inferSpecializedProviderFromUrl(url) {
  const safe = sanitizeWorkerStartUrl(url);
  if (!safe) return null;
  try {
    const parsed = new URL(safe);
    const host = parsed.hostname.toLowerCase();
    if (host === "vertexaisearch.cloud.google") return "gemini_enterprise";
    if (host === "de.aipass.net") {
      return /^\/ge\/open(?:\/|$)/i.test(parsed.pathname) ? "gemini_enterprise" : "aipass";
    }
  } catch {
    // ignore
  }
  return null;
}

const SESSION_ID_RE = /^[a-z0-9][a-z0-9._:-]{0,95}$/i;

export function sanitizeSessionId(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (!SESSION_ID_RE.test(s)) {
    const err = new Error("Invalid sessionId format: use 1-96 letters, numbers, '.', '_', ':', or '-'.");
    err.statusCode = 400;
    throw err;
  }
  return s;
}

let _db = null;

function initSchema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 10000;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      email TEXT DEFAULT '',
      profile_name TEXT NOT NULL,
      profile_dir TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'worker',
      host_node TEXT DEFAULT '',
      headless INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'needs_auth',
      cooldown_until TEXT,
      manual_cooldown INTEGER NOT NULL DEFAULT 0,
      last_used_at TEXT,
      last_error TEXT,
      note TEXT DEFAULT '',
      usage_json TEXT,
      node_states_json TEXT DEFAULT '{}',
      provider TEXT NOT NULL DEFAULT 'gemini_web',
      supports_mcp INTEGER NOT NULL DEFAULT 1,
      start_url TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS threads (
      thread_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT 'แชทใหม่',
      active_account_id TEXT,
      active_tab_url TEXT,
      rolling_summary TEXT DEFAULT '',
      summary_upto_seq INTEGER NOT NULL DEFAULT 0,
      linked_session_id TEXT DEFAULT '',
      origin TEXT NOT NULL DEFAULT 'dashboard',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tasks (
      task_id TEXT PRIMARY KEY,
      thread_id TEXT,
      resume_tab_url TEXT,
      title TEXT DEFAULT '',
      prompt TEXT NOT NULL DEFAULT '',
      dispatched_prompt TEXT,
      attachments_json TEXT DEFAULT '[]',
      mention_nomsod INTEGER NOT NULL DEFAULT 1,
      is_handoff_compact INTEGER NOT NULL DEFAULT 0,
      assigned_account_id TEXT,
      controller_account_id TEXT,
      controller_email TEXT,
      controller_chat_url TEXT,
      wake_on_complete INTEGER NOT NULL DEFAULT 0,
      can_auto_wake_controller INTEGER NOT NULL DEFAULT 0,
      tried_account_ids_json TEXT DEFAULT '[]',
      attempt INTEGER NOT NULL DEFAULT 1,
      max_retries INTEGER NOT NULL DEFAULT 2,
      notify_telegram INTEGER NOT NULL DEFAULT 1,
      nomsod_session_id TEXT,
      headless INTEGER NOT NULL DEFAULT 1,
      timeout_sec INTEGER NOT NULL DEFAULT 300,
      runner_pid INTEGER,
      chrome_pid INTEGER,
      status TEXT NOT NULL DEFAULT 'running',
      result_summary TEXT DEFAULT '',
      result_source TEXT,
      artifact_paths_json TEXT DEFAULT '[]',
      error TEXT,
      tab_url TEXT,
      last_event_id INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT UNIQUE NOT NULL,
      thread_id TEXT NOT NULL,
      role TEXT NOT NULL,
      task_id TEXT,
      account_id TEXT,
      account_email TEXT DEFAULT '',
      status TEXT,
      text TEXT DEFAULT '',
      result_source TEXT,
      artifact_paths_json TEXT DEFAULT '[]',
      attachments_json TEXT DEFAULT '[]',
      tab_url TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (thread_id) REFERENCES threads(thread_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS task_events (
      event_id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      type TEXT NOT NULL,
      message TEXT DEFAULT '',
      extra_json TEXT DEFAULT '{}',
      time TEXT NOT NULL,
      FOREIGN KEY (task_id) REFERENCES tasks(task_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS deleted_threads (
      thread_id TEXT PRIMARY KEY,
      deleted_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_messages_thread_seq ON messages(thread_id, seq);
    CREATE INDEX IF NOT EXISTS idx_messages_task ON messages(task_id);
    CREATE INDEX IF NOT EXISTS idx_events_task ON task_events(task_id, event_id);
    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
    CREATE INDEX IF NOT EXISTS idx_tasks_updated ON tasks(updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_threads_updated ON threads(updated_at DESC);
  `);

  // Non-destructive column migrations for existing workers.db instances
  const threadCols = db.prepare("PRAGMA table_info(threads)").all().map((c) => c.name);
  if (!threadCols.includes("linked_session_id")) {
    db.exec("ALTER TABLE threads ADD COLUMN linked_session_id TEXT DEFAULT ''");
  }
  if (!threadCols.includes("origin")) {
    db.exec("ALTER TABLE threads ADD COLUMN origin TEXT NOT NULL DEFAULT 'dashboard'");
  }
  if (!threadCols.includes("active_mode")) {
    db.exec("ALTER TABLE threads ADD COLUMN active_mode TEXT DEFAULT 'work'");
  }
  if (!threadCols.includes("pinned")) {
    db.exec("ALTER TABLE threads ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0");
  }
  if (!threadCols.includes("archived")) {
    db.exec("ALTER TABLE threads ADD COLUMN archived INTEGER NOT NULL DEFAULT 0");
  }
  const taskCols = db.prepare("PRAGMA table_info(tasks)").all().map((c) => c.name);
  if (!taskCols.includes("started_at")) {
    db.exec("ALTER TABLE tasks ADD COLUMN started_at TEXT");
  }
  if (!taskCols.includes("selected_model")) {
    db.exec("ALTER TABLE tasks ADD COLUMN selected_model TEXT");
  }
  if (!taskCols.includes("thinking_effort")) {
    db.exec("ALTER TABLE tasks ADD COLUMN thinking_effort TEXT");
  }
  const accCols = db.prepare("PRAGMA table_info(accounts)").all().map((c) => c.name);
  if (!accCols.includes("node_states_json")) {
    db.exec("ALTER TABLE accounts ADD COLUMN node_states_json TEXT DEFAULT '{}'");
  }
  if (!accCols.includes("provider")) {
    db.exec("ALTER TABLE accounts ADD COLUMN provider TEXT NOT NULL DEFAULT 'gemini_web'");
  }
  if (!accCols.includes("supports_mcp")) {
    db.exec("ALTER TABLE accounts ADD COLUMN supports_mcp INTEGER NOT NULL DEFAULT 1");
  }
  if (!accCols.includes("start_url")) {
    db.exec("ALTER TABLE accounts ADD COLUMN start_url TEXT DEFAULT ''");
  }
}

function migrateLegacyJsonIfNeeded(db) {
  const migrated = db.prepare("SELECT value FROM meta WHERE key = 'migrated_json_v1'").get();
  if (migrated) return;

  const accCount = db.prepare("SELECT COUNT(*) AS c FROM accounts").get().c;
  const legacyPath = getLegacyJsonStatePath();
  if (accCount === 0 && fs.existsSync(legacyPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(legacyPath, "utf8"));
      const now = new Date().toISOString();
      db.exec("BEGIN IMMEDIATE");
      try {
        const insAcc = db.prepare(`
          INSERT OR REPLACE INTO accounts (
            id, email, profile_name, profile_dir, role, host_node, headless, status,
            cooldown_until, manual_cooldown, last_used_at, last_error, note, usage_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
        `);
        for (const a of Object.values(parsed?.accounts || {})) {
          insAcc.run(
            a.id,
            a.email || "",
            a.profileName || `gw-${a.id}`,
            a.profileDir || path.join(getProfilesBaseDir(), a.profileName || `gw-${a.id}`),
            a.role || "worker",
            a.hostNode || os.hostname(),
            a.headless === false ? 0 : 1,
            a.status || "needs_auth",
            a.cooldownUntil || null,
            a.lastUsedAt || null,
            a.lastError || null,
            a.note || "",
            a.usage ? JSON.stringify(a.usage) : null,
            a.createdAt || now,
            a.updatedAt || now
          );
        }

        const insThread = db.prepare(`
          INSERT OR REPLACE INTO threads (
            thread_id, title, active_account_id, active_tab_url, rolling_summary, summary_upto_seq, created_at, updated_at
          ) VALUES (?, ?, ?, ?, '', 0, ?, ?)
        `);
        const insMsg = db.prepare(`
          INSERT OR IGNORE INTO messages (
            id, thread_id, role, task_id, account_id, account_email, status, text,
            result_source, artifact_paths_json, attachments_json, tab_url, error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?)
        `);
        for (const th of Object.values(parsed?.threads || {})) {
          insThread.run(
            th.threadId,
            th.title || "แชทใหม่",
            th.activeAccountId || null,
            th.activeTabUrl || null,
            th.createdAt || now,
            th.updatedAt || now
          );
          for (const m of th.messages || []) {
            insMsg.run(
              m.id || `m_${crypto.randomBytes(4).toString("hex")}`,
              th.threadId,
              m.role || "user",
              m.taskId || null,
              m.accountId || null,
              m.accountEmail || "",
              m.status || null,
              m.text || "",
              m.resultSource || null,
              JSON.stringify(Array.isArray(m.artifactPaths) ? m.artifactPaths : []),
              m.tabUrl || null,
              m.error || null,
              m.createdAt || now,
              m.updatedAt || now
            );
          }
        }

        const insTask = db.prepare(`
          INSERT OR REPLACE INTO tasks (
            task_id, thread_id, resume_tab_url, title, prompt, dispatched_prompt, attachments_json,
            mention_nomsod, is_handoff_compact, assigned_account_id, controller_account_id,
            controller_email, controller_chat_url, wake_on_complete, can_auto_wake_controller,
            tried_account_ids_json, attempt, max_retries, notify_telegram, nomsod_session_id,
            headless, timeout_sec, runner_pid, chrome_pid, status, result_summary, result_source,
            artifact_paths_json, error, tab_url, last_event_id, created_at, updated_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, ?, '[]', 1, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const insEv = db.prepare(`
          INSERT INTO task_events (task_id, type, message, extra_json, time) VALUES (?, ?, ?, ?, ?)
        `);
        for (const t of Object.values(parsed?.tasks || {})) {
          insTask.run(
            t.taskId,
            t.threadId || null,
            t.resumeTabUrl || null,
            t.title || "",
            t.prompt || "",
            t.dispatchedPrompt || null,
            t.assignedAccountId || null,
            t.controllerAccountId || null,
            t.controllerEmail || null,
            t.controllerChatUrl || null,
            t.wakeOnComplete ? 1 : 0,
            t.canAutoWakeController ? 1 : 0,
            JSON.stringify(Array.isArray(t.triedAccountIds) ? t.triedAccountIds : []),
            Number(t.attempt) || 1,
            Number(t.maxRetries ?? 2),
            t.notifyTelegram === false ? 0 : 1,
            t.nomsodSessionId || null,
            t.headless === false ? 0 : 1,
            Number(t.timeoutSec) || 300,
            Number.isInteger(t.runnerPid) ? t.runnerPid : null,
            t.status || "failed",
            t.resultSummary || "",
            t.resultSource || null,
            JSON.stringify(Array.isArray(t.artifactPaths) ? t.artifactPaths : []),
            t.error || null,
            t.tabUrl || null,
            Number(t.lastEventId) || 0,
            t.createdAt || now,
            t.updatedAt || now,
            t.completedAt || null
          );
          for (const ev of t.events || []) {
            insEv.run(
              t.taskId,
              ev.type || "event",
              String(ev.message || "").slice(0, 600),
              "{}",
              ev.time || now
            );
          }
        }
        db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('migrated_json_v1', ?)").run(now);
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      try {
        fs.copyFileSync(legacyPath, `${legacyPath}.migrated.bak`);
      } catch {
        // non-fatal
      }
    } catch {
      // Leave legacy JSON untouched if corrupt; mark schema ready
    }
  } else {
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('migrated_json_v1', ?)").run(new Date().toISOString());
  }
}

export function getDb() {
  if (_db) return _db;
  const dir = getDataDir();
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(getDbPath());
  initSchema(db);
  migrateLegacyJsonIfNeeded(db);
  _db = db;
  return _db;
}

function withTransaction(fn) {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const res = fn(db);
    db.exec("COMMIT");
    return res;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }
}

function rowToAccount(r) {
  if (!r) return null;
  return {
    id: r.id,
    email: r.email || "",
    profileName: r.profile_name,
    profileDir: r.profile_dir,
    role: r.role || "worker",
    hostNode: r.host_node || os.hostname(),
    headless: Boolean(r.headless),
    status: r.status || "needs_auth",
    cooldownUntil: r.cooldown_until || null,
    manualCooldown: Boolean(r.manual_cooldown),
    lastUsedAt: r.last_used_at || null,
    lastError: r.last_error || null,
    note: r.note || "",
    usage: safeJsonParse(r.usage_json, null),
    nodeStates: normalizeNodeStates(safeJsonParse(r.node_states_json, {})),
    provider: r.provider || "gemini_web",
    supportsMcp: r.supports_mcp === undefined || r.supports_mcp === null ? true : Boolean(r.supports_mcp),
    startUrl: r.start_url || "",
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function rowToTask(r) {
  if (!r) return null;
  return {
    taskId: r.task_id,
    threadId: r.thread_id || null,
    resumeTabUrl: r.resume_tab_url || null,
    title: r.title || "",
    prompt: r.prompt || "",
    dispatchedPrompt: r.dispatched_prompt || null,
    attachments: safeJsonParse(r.attachments_json, []),
    mentionNomsod: r.mention_nomsod !== 0,
    isHandoffCompact: Boolean(r.is_handoff_compact),
    assignedAccountId: r.assigned_account_id || null,
    controllerAccountId: r.controller_account_id || null,
    controllerEmail: r.controller_email || null,
    controllerChatUrl: r.controller_chat_url || null,
    wakeOnComplete: Boolean(r.wake_on_complete),
    canAutoWakeController: Boolean(r.can_auto_wake_controller),
    triedAccountIds: safeJsonParse(r.tried_account_ids_json, []),
    attempt: Number(r.attempt) || 1,
    maxRetries: Number(r.max_retries ?? 2),
    notifyTelegram: r.notify_telegram !== 0,
    nomsodSessionId: r.nomsod_session_id || null,
    selectedModel: r.selected_model || null,
    thinkingEffort: normalizeThinkingEffort(r.thinking_effort),
    headless: Boolean(r.headless),
    timeoutSec: Number(r.timeout_sec) || 300,
    runnerPid: Number.isInteger(r.runner_pid) ? r.runner_pid : null,
    chromePid: Number.isInteger(r.chrome_pid) ? r.chrome_pid : null,
    status: r.status || "running",
    resultSummary: r.result_summary || "",
    resultSource: r.result_source || null,
    artifactPaths: safeJsonParse(r.artifact_paths_json, []),
    error: r.error || null,
    tabUrl: r.tab_url || null,
    lastEventId: Number(r.last_event_id) || 0,
    createdAt: r.created_at,
    startedAt: r.started_at || r.created_at,
    updatedAt: r.updated_at,
    completedAt: r.completed_at || null,
  };
}

function rowToMessage(r) {
  if (!r) return null;
  return {
    seq: Number(r.seq),
    id: r.id,
    threadId: r.thread_id,
    role: r.role,
    taskId: r.task_id || null,
    accountId: r.account_id || null,
    accountEmail: r.account_email || "",
    status: r.status || null,
    text: r.text || "",
    resultSource: r.result_source || null,
    artifactPaths: safeJsonParse(r.artifact_paths_json, []),
    attachments: safeJsonParse(r.attachments_json, []),
    tabUrl: r.tab_url || null,
    error: r.error || null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function getAccount(accountId) {
  const db = getDb();
  return rowToAccount(db.prepare("SELECT * FROM accounts WHERE id = ?").get(sanitizeId(accountId)));
}

export function listAccounts() {
  const db = getDb();
  return db.prepare("SELECT * FROM accounts ORDER BY created_at ASC").all().map(rowToAccount);
}

export function getTaskRaw(taskId) {
  const db = getDb();
  return rowToTask(db.prepare("SELECT * FROM tasks WHERE task_id = ?").get(taskId));
}

export function getLatestTaskEvent(taskId) {
  const db = getDb();
  const row = db
    .prepare("SELECT event_id, type, message, time FROM task_events WHERE task_id = ? ORDER BY event_id DESC LIMIT 1")
    .get(taskId);
  if (!row) return null;
  return { eventId: Number(row.event_id), type: row.type, message: row.message, time: row.time };
}

export function isAccountLocallyEligible(account, nowMs = Date.now()) {
  return isAccEligibleForWork(account, nowMs);
}

// Backwards-compatible snapshot helper for callers expecting loadState()
export function loadState() {
  const db = getDb();
  const accounts = {};
  for (const a of listAccounts()) accounts[a.id] = a;
  const tasks = {};
  for (const r of db.prepare("SELECT * FROM tasks").all()) {
    const t = rowToTask(r);
    tasks[t.taskId] = t;
  }
  return { version: 2, accounts, tasks };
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

export function upsertAccount({
  id,
  email,
  profileName,
  role,
  headless,
  status,
  cooldownMinutes,
  note,
  provider,
  supportsMcp,
  startUrl,
}) {
  return withTransaction((db) => {
    const accountId = sanitizeId(id || (email ? email.split("@")[0] : ""), "worker");
    const existing = rowToAccount(db.prepare("SELECT * FROM accounts WHERE id = ?").get(accountId)) || {};
    const now = new Date().toISOString();
    const resolvedProfile = sanitizeId(profileName || existing.profileName || `gw-${accountId}`, `gw-${accountId}`);
    const resolvedRole = ["pool", "worker", "controller", "both"].includes(role)
      ? role
      : existing.role || "pool";
    const resolvedProvider = ["gemini_web", "gemini_enterprise", "aipass"].includes(provider)
      ? provider
      : existing.provider || "gemini_web";
    const resolvedSupportsMcp = isSpecializedProvider(resolvedProvider)
      ? false
      : typeof supportsMcp === "boolean"
        ? supportsMcp
        : (existing.supportsMcp ?? true);
    const resolvedStartUrl =
      typeof startUrl === "string"
        ? sanitizeWorkerStartUrl(startUrl)
        : sanitizeWorkerStartUrl(existing.startUrl || "");

    let cooldownUntil = existing.cooldownUntil ?? null;
    let manualCooldown = existing.manualCooldown ? 1 : 0;
    if (typeof cooldownMinutes === "number") {
      cooldownUntil =
        cooldownMinutes > 0
          ? new Date(Date.now() + cooldownMinutes * 60_000).toISOString()
          : null;
      manualCooldown = cooldownMinutes > 0 ? 1 : 0;
    } else if (status === "idle") {
      cooldownUntil = null;
      manualCooldown = 0;
    } else if (status === "cooldown" && !cooldownUntil) {
      cooldownUntil = new Date(Date.now() + 180 * 60_000).toISOString();
      manualCooldown = 1;
    }

    const record = {
      id: accountId,
      email: typeof email === "string" && email.trim() ? email.trim() : existing.email || "",
      profileName: resolvedProfile,
      profileDir: path.join(getProfilesBaseDir(), resolvedProfile),
      role: resolvedRole,
      hostNode: getLocalNodeName(),
      headless: typeof headless === "boolean" ? headless : (existing.headless ?? true),
      status: status || existing.status || "needs_auth",
      cooldownUntil,
      manualCooldown: Boolean(manualCooldown),
      lastUsedAt: existing.lastUsedAt || null,
      lastError: status === "idle" ? null : (existing.lastError || null),
      note: typeof note === "string" ? note.trim() : (existing.note || ""),
      usage: existing.usage || null,
      provider: resolvedProvider,
      supportsMcp: resolvedSupportsMcp,
      startUrl: resolvedStartUrl,
      createdAt: existing.createdAt || now,
      updatedAt: now,
    };
    record.nodeStates = withUpdatedLocalNodeState(existing.nodeStates, record, now);

    db.prepare(`
      INSERT OR REPLACE INTO accounts (
        id, email, profile_name, profile_dir, role, host_node, headless, status,
        cooldown_until, manual_cooldown, last_used_at, last_error, note, usage_json, node_states_json,
        provider, supports_mcp, start_url, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.id,
      record.email,
      record.profileName,
      record.profileDir,
      record.role,
      record.hostNode,
      record.headless ? 1 : 0,
      record.status,
      record.cooldownUntil,
      manualCooldown,
      record.lastUsedAt,
      record.lastError,
      record.note,
      record.usage ? JSON.stringify(record.usage) : null,
      JSON.stringify(record.nodeStates),
      record.provider,
      record.supportsMcp ? 1 : 0,
      record.startUrl,
      record.createdAt,
      record.updatedAt
    );

    return record;
  });
}

function expireCooldownsInTx(db, nowMs) {
  const rows = db.prepare("SELECT * FROM accounts WHERE status = 'cooldown' AND cooldown_until IS NOT NULL").all();
  const nowIso = new Date(nowMs).toISOString();
  for (const r of rows) {
    const untilMs = Date.parse(r.cooldown_until);
    if (!Number.isFinite(untilMs) || untilMs <= nowMs) {
      let usage = safeJsonParse(r.usage_json, null);
      if (usage?.currentResetAt && Date.parse(usage.currentResetAt) <= nowMs) {
        usage.currentUsedPct = 0;
      }
      const nextNodeStates = withUpdatedLocalNodeState(
        safeJsonParse(r.node_states_json, {}),
        { status: "idle", cooldownUntil: null, usage, lastUsedAt: r.last_used_at, lastError: r.last_error },
        nowIso
      );
      db.prepare(`
        UPDATE accounts
        SET status = 'idle', cooldown_until = NULL, manual_cooldown = 0, usage_json = ?, node_states_json = ?, updated_at = ?
        WHERE id = ?
      `).run(usage ? JSON.stringify(usage) : r.usage_json, JSON.stringify(nextNodeStates), nowIso, r.id);
    }
  }
}

function isAccEligibleForWork(acc, nowMs) {
  if (!acc) return false;
  let effectiveStatus = acc.status;
  if (acc.status === "cooldown" && acc.cooldownUntil) {
    const untilMs = Date.parse(acc.cooldownUntil);
    if (!Number.isFinite(untilMs) || untilMs <= nowMs) effectiveStatus = "idle";
  }
  if (effectiveStatus !== "idle") return false;
  const curPct = typeof acc.usage?.currentUsedPct === "number" ? acc.usage.currentUsedPct : null;
  const wkPct = typeof acc.usage?.weeklyUsedPct === "number" ? acc.usage.weeklyUsedPct : null;
  if (curPct !== null && curPct >= 95) return false;
  if (wkPct !== null && wkPct >= 98) return false;
  return true;
}

function pickBestIdleAccountInTx(
  db,
  preferredAccountId,
  excludeIds = [],
  nowMs = Date.now(),
  excludeEmails = [],
  mode = "work",
  requiredProvider = null
) {
  expireCooldownsInTx(db, nowMs);
  const requireMcp = mode !== "chat";
  const excluded = new Set((excludeIds || []).filter(Boolean).map((x) => sanitizeId(x)));
  const excludedEmailSet = new Set(
    (excludeEmails || [])
      .filter((e) => typeof e === "string" && e.trim())
      .map((e) => e.trim().toLowerCase())
  );
  const accounts = db.prepare("SELECT * FROM accounts").all().map(rowToAccount);

  const maxTabsPerAcc = getMaxTabsPerAccount();
  const runningCountByAcc = new Map();
  for (const row of db
    .prepare("SELECT assigned_account_id AS acc_id, COUNT(*) AS c FROM tasks WHERE status = 'running' AND assigned_account_id IS NOT NULL GROUP BY assigned_account_id")
    .all()) {
    runningCountByAcc.set(row.acc_id, Number(row.c) || 0);
  }
  const runningByProfile = new Map();
  for (const a of accounts) {
    const key = canonicalProfileDir(a.profileDir);
    if (!key) continue;
    if (a.status === "busy" || (runningCountByAcc.get(a.id) || 0) > 0) {
      const list = runningByProfile.get(key) || [];
      list.push(a.id);
      runningByProfile.set(key, list);
    }
  }
  const busySiblingsFor = (acc) => {
    const key = canonicalProfileDir(acc?.profileDir);
    if (!key) return [];
    return (runningByProfile.get(key) || []).filter((id) => id !== acc.id);
  };
  const hasTabCapacity = (acc) => {
    if (busySiblingsFor(acc).length > 0) return false;
    const cap = process.platform === "win32" && isSpecializedProvider(acc.provider) ? 1 : maxTabsPerAcc;
    const rawRunning = runningCountByAcc.get(acc.id) || 0;
    const active = cap === 1 && acc.status === "busy" ? Math.max(rawRunning, 1) : rawRunning;
    return active < cap;
  };

  let chosen = null;
  if (preferredAccountId) {
    const targetId = sanitizeId(preferredAccountId);
    const exact = accounts.find((a) => a.id === targetId);
    if (!exact) {
      throw new Error(`Worker account "${preferredAccountId}" not found. Register it first via worker_account_upsert.`);
    }
    if (requireMcp && isChatOnlyAccount(exact)) {
      throw new Error(`Account "${exact.id}" is chat-only (no MCP) and cannot run work tasks.`);
    }
    const busySiblings = busySiblingsFor(exact);
    if (busySiblings.length > 0) {
      const err = new Error(
        `Shared Chrome profile "${exact.profileName}" is currently busy (${busySiblings.join(", ")}). Wait for it to finish before starting "${exact.id}".`
      );
      err.statusCode = 409;
      throw err;
    }
    if (!hasTabCapacity(exact)) {
      const cap = process.platform === "win32" && isSpecializedProvider(exact.provider) ? 1 : maxTabsPerAcc;
      const err = new Error(`Worker account "${exact.id}" reached max concurrent tabs (${cap}).`);
      err.statusCode = 409;
      throw err;
    }
    if (exact.status === "needs_auth") {
      throw new Error(`Worker account "${exact.id}" needs sign-in. Run worker_account_takeover(accountId="${exact.id}") first.`);
    }
    if (exact.status === "cooldown" && exact.cooldownUntil && Date.parse(exact.cooldownUntil) > nowMs) {
      throw new Error(`Worker account "${exact.id}" is in quota cooldown until ${exact.cooldownUntil}.`);
    }
    chosen = exact;
  } else {
    const eligible = accounts.filter((a) => {
      if (excluded.has(a.id)) return false;
      if (a.email && excludedEmailSet.has(a.email.trim().toLowerCase())) return false;
      if (requiredProvider && (a.provider || "gemini_web") !== requiredProvider) return false;
      if (requireMcp && isChatOnlyAccount(a)) return false;
      if (busySiblingsFor(a).length > 0) return false;
      if (isAccEligibleForWork(a, nowMs) && hasTabCapacity(a)) return true;
      // Multi-tab Chrome pool: allow busy accounts that still have tab capacity and quota
      if (a.status === "busy" && hasTabCapacity(a)) {
        const curPct = typeof a.usage?.currentUsedPct === "number" ? a.usage.currentUsedPct : 0;
        const wkPct = typeof a.usage?.weeklyUsedPct === "number" ? a.usage.weeklyUsedPct : 0;
        return curPct < 95 && wkPct < 98;
      }
      return false;
    });
    if (!eligible.length) {
      const summary = accounts.map((a) => `${a.id}:${a.status}${isChatOnlyAccount(a) ? "(chat)" : ""}`).join(", ") || "(no accounts registered)";
      throw new Error(`No idle ${requireMcp ? "MCP-capable " : ""}worker accounts with remaining quota (${summary}).`);
    }
    eligible.sort((a, b) => {
      // In chat mode, prioritize chat-only / Enterprise accounts first to preserve MCP Pro quota
      if (mode === "chat") {
        const aChatOnly = isChatOnlyAccount(a) ? 0 : 1;
        const bChatOnly = isChatOnlyAccount(b) ? 0 : 1;
        if (aChatOnly !== bChatOnly) return aChatOnly - bChatOnly;
      }
      const ra = runningCountByAcc.get(a.id) || 0;
      const rb = runningCountByAcc.get(b.id) || 0;
      if (ra !== rb) return ra - rb;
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
    chosen = eligible[0];
  }

  const nowIso = new Date(nowMs).toISOString();
  const nextChosen = { ...chosen, status: "busy", lastUsedAt: nowIso, lastError: null, updatedAt: nowIso };
  nextChosen.nodeStates = withUpdatedLocalNodeState(chosen.nodeStates, nextChosen, nowIso);
  db.prepare("UPDATE accounts SET status = 'busy', last_used_at = ?, last_error = NULL, node_states_json = ?, updated_at = ? WHERE id = ?")
    .run(nowIso, JSON.stringify(nextChosen.nodeStates), nowIso, chosen.id);
  return nextChosen;
}

export function pickAvailableAccount(preferredAccountId, excludeIds = [], options = {}) {
  const excludeEmails = Array.isArray(options?.excludeEmails) ? options.excludeEmails : [];
  const mode = options?.mode === "chat" ? "chat" : "work";
  const requiredProvider = typeof options?.requiredProvider === "string" && options.requiredProvider ? options.requiredProvider : null;
  return withTransaction((db) => pickBestIdleAccountInTx(db, preferredAccountId, excludeIds, Date.now(), excludeEmails, mode, requiredProvider));
}

export function isAccountUsableForSticky(accountId) {
  if (!accountId) return false;
  const acc = getAccount(accountId);
  return isAccEligibleForWork(acc, Date.now());
}

/**
 * Atomic transaction for sending a message in a chat room:
 * - Prevents concurrent sends while a task is already running in this thread (409).
 * - Atomically checks sticky account usability & reserves either sticky or fallback account (zero TOCTOU).
 */
export function acquireAccountForThread(threadId, { preferredAccountId = null, forceSwitch = false, mode = "work" } = {}) {
  return withTransaction((db) => {
    const th = db.prepare("SELECT * FROM threads WHERE thread_id = ?").get(threadId);
    if (!th) {
      const err = new Error("Thread not found");
      err.statusCode = 404;
      throw err;
    }

    const running = db.prepare("SELECT task_id FROM tasks WHERE thread_id = ? AND status = 'running' LIMIT 1").get(threadId);
    if (running) {
      const err = new Error(`ห้องนี้กำลังรันงาน ${running.task_id} อยู่ กรุณารอให้เสร็จหรือกด Cancel ก่อนส่งข้อความถัดไป`);
      err.statusCode = 409;
      throw err;
    }

    const msgCount = db.prepare("SELECT COUNT(*) AS c FROM messages WHERE thread_id = ?").get(threadId).c;
    const hasPrior = msgCount > 0;
    const prevAccId = th.active_account_id || null;
    const nowMs = Date.now();
    expireCooldownsInTx(db, nowMs);

    let account = null;
    let resumeTabUrl = null;
    let resumedSameChat = false;
    let switchedAccount = false;

    const prevAcc = prevAccId ? rowToAccount(db.prepare("SELECT * FROM accounts WHERE id = ?").get(prevAccId)) : null;
    const prevSupportsMode = prevAcc && (mode === "chat" || !isChatOnlyAccount(prevAcc));

    if (!forceSwitch && hasPrior && prevSupportsMode && isAccEligibleForWork(prevAcc, nowMs)) {
      account = pickBestIdleAccountInTx(db, prevAcc.id, [], nowMs, [], mode);
      if (isGeminiThreadUrl(th.active_tab_url)) {
        resumeTabUrl = th.active_tab_url.trim();
        resumedSameChat = true;
      }
    } else {
      const exclude = forceSwitch && prevAccId ? [prevAccId] : [];
      const reqAcc = !hasPrior && preferredAccountId ? preferredAccountId : null;
      account = pickBestIdleAccountInTx(db, reqAcc, exclude, nowMs, [], mode);
      if (hasPrior && prevAccId && prevAccId !== account.id) {
        switchedAccount = true;
      }
    }

    return {
      thread: {
        threadId: th.thread_id,
        title: th.title,
        activeAccountId: prevAccId,
        activeTabUrl: th.active_tab_url || null,
        rollingSummary: th.rolling_summary || "",
        summaryUptoSeq: Number(th.summary_upto_seq) || 0,
      },
      account,
      prevAccountId: prevAccId,
      resumeTabUrl,
      resumedSameChat,
      switchedAccount,
      hasPrior,
    };
  });
}

export function reconcileStaleTasks() {
  const db = getDb();
  // Read-only fast path: zero disk writes when nothing is stale!
  const runningRows = db.prepare("SELECT * FROM tasks WHERE status = 'running'").all();
  if (!runningRows.length) return [];

  const nowMs = Date.now();
  const stale = [];
  for (const r of runningRows) {
    const startedMs = Date.parse(r.started_at || r.created_at) || nowMs;
    const ageSinceStartMs = nowMs - startedMs;
    const ageSinceUpdateMs = nowMs - (Date.parse(r.updated_at) || startedMs);
    const pidDead = Number.isInteger(r.runner_pid) && ageSinceUpdateMs > 5000 && !isProcessAlive(r.runner_pid);
    const hardTimeoutMs = ((Number(r.timeout_sec) || 300) + 60) * 1000;
    const timedOut = ageSinceStartMs > hardTimeoutMs;
    if (pidDead || timedOut) {
      stale.push({
        task: rowToTask(r),
        reason: pidDead
          ? `Runner process (PID ${r.runner_pid}) exited unexpectedly`
          : `Task exceeded timeout window (${r.timeout_sec}s)`,
      });
    }
  }
  if (!stale.length) return [];

  return withTransaction((txDb) => {
    const nowIso = new Date().toISOString();
    const recovered = [];
    for (const { task, reason } of stale) {
      const current = txDb.prepare("SELECT status FROM tasks WHERE task_id = ?").get(task.taskId);
      if (!current || current.status !== "running") continue;

      txDb.prepare(`
        UPDATE tasks SET status = 'failed', error = ?, completed_at = ?, updated_at = ?
        WHERE task_id = ?
      `).run(reason, nowIso, nowIso, task.taskId);

      appendEventInTx(txDb, task.taskId, "reconciled", reason);

      if (task.assignedAccountId) {
        const remainingForAcc = Number(
          txDb
            .prepare("SELECT COUNT(*) AS c FROM tasks WHERE status = 'running' AND assigned_account_id = ?")
            .get(task.assignedAccountId)?.c || 0,
        );
        if (remainingForAcc === 0) {
          txDb.prepare(`
            UPDATE accounts SET status = 'idle', last_error = ?, updated_at = ?
            WHERE id = ? AND status = 'busy'
          `).run(reason, nowIso, task.assignedAccountId);
        }
      }
      const updated = rowToTask(txDb.prepare("SELECT * FROM tasks WHERE task_id = ?").get(task.taskId));
      syncTaskToThreadInTx(txDb, updated);
      recovered.push({ taskId: task.taskId, reason });
    }
    return recovered;
  });
}

export function setAccountState(accountId, patch) {
  return withTransaction((db) => {
    const id = sanitizeId(accountId);
    const existing = rowToAccount(db.prepare("SELECT * FROM accounts WHERE id = ?").get(id));
    if (!existing) return null;
    const now = new Date().toISOString();
    const next = { ...existing, ...patch, updatedAt: now };
    if (patch.clearUsage) {
      next.usage = null;
    }
    next.nodeStates = withUpdatedLocalNodeState(existing.nodeStates, next, now);
    const manualCooldown =
      patch.status === "idle"
        ? 0
        : typeof patch.manualCooldown === "boolean"
          ? (patch.manualCooldown ? 1 : 0)
          : (existing.manualCooldown ? 1 : 0);

    db.prepare(`
      UPDATE accounts
      SET status = ?, cooldown_until = ?, manual_cooldown = ?, last_error = ?, note = ?, headless = ?, role = ?, usage_json = ?, node_states_json = ?, updated_at = ?
      WHERE id = ?
    `).run(
      next.status,
      next.cooldownUntil || null,
      manualCooldown,
      next.lastError || null,
      next.note || "",
      next.headless ? 1 : 0,
      next.role || "worker",
      next.usage ? JSON.stringify(next.usage) : null,
      JSON.stringify(next.nodeStates),
      now,
      id
    );
    return next;
  });
}

export function recordAccountUsage(accountId, usage) {
  if (!usage) return null;
  return withTransaction((db) => {
    const id = sanitizeId(accountId);
    const acc = rowToAccount(db.prepare("SELECT * FROM accounts WHERE id = ?").get(id));
    if (!acc) return null;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    let nextStatus = acc.status;
    let nextCooldown = acc.cooldownUntil;
    let manualCooldown = acc.manualCooldown ? 1 : 0;

    if (typeof usage.weeklyUsedPct === "number" && usage.weeklyUsedPct >= 98) {
      nextStatus = "cooldown";
      const parsedReset = usage.weeklyResetAt ? Date.parse(usage.weeklyResetAt) : NaN;
      nextCooldown = Number.isFinite(parsedReset)
        ? new Date(parsedReset + 60_000).toISOString()
        : new Date(nowMs + 6 * 3600_000).toISOString();
      manualCooldown = 0;
    } else if (typeof usage.currentUsedPct === "number" && usage.currentUsedPct >= 95) {
      nextStatus = "cooldown";
      const parsedReset = usage.currentResetAt ? Date.parse(usage.currentResetAt) : NaN;
      nextCooldown = Number.isFinite(parsedReset)
        ? new Date(parsedReset + 60_000).toISOString()
        : new Date(nowMs + 3 * 3600_000).toISOString();
      manualCooldown = 0;
    } else if (
      acc.status === "needs_auth" ||
      acc.status === "error" ||
      (acc.status === "cooldown" && !acc.manualCooldown)
    ) {
      // Auto-recover to idle when live usage is verified and under threshold
      nextStatus = "idle";
      nextCooldown = null;
    }

    const mergedUsage = {
      ...(acc.usage && typeof acc.usage === "object" ? acc.usage : {}),
      ...(usage && typeof usage === "object" ? usage : {}),
    };
    if (
      (!Array.isArray(usage?.availableModels) || usage.availableModels.length === 0) &&
      Array.isArray(acc.usage?.availableModels) &&
      acc.usage.availableModels.length > 0
    ) {
      mergedUsage.availableModels = acc.usage.availableModels;
    }
    if (!usage?.currentModel && acc.usage?.currentModel) {
      mergedUsage.currentModel = acc.usage.currentModel;
    }
    const nextLastError = nextStatus === "idle" ? null : acc.lastError;
    const nextAcc = {
      ...acc,
      usage: mergedUsage,
      status: nextStatus,
      cooldownUntil: nextCooldown,
      lastError: nextLastError,
      updatedAt: nowIso,
    };
    nextAcc.nodeStates = withUpdatedLocalNodeState(acc.nodeStates, nextAcc, nowIso);

    db.prepare(`
      UPDATE accounts
      SET usage_json = ?, status = ?, cooldown_until = ?, manual_cooldown = ?, last_error = ?, node_states_json = ?, updated_at = ?
      WHERE id = ?
    `).run(JSON.stringify(mergedUsage), nextStatus, nextCooldown || null, manualCooldown, nextLastError, JSON.stringify(nextAcc.nodeStates), nowIso, id);

    return nextAcc;
  });
}

/**
 * Export safe cluster-syncable account registry (metadata + per-node statuses only;
 * NEVER includes Chrome profileDir, cookies, or auth tokens).
 */
export function exportAccountRegistry() {
  const localNode = getLocalNodeName();
  const nowIso = new Date().toISOString();
  const accounts = listAccounts().map((a) => {
    const nodeStates = withUpdatedLocalNodeState(a.nodeStates, a, a.updatedAt || nowIso);
    return {
      id: a.id,
      email: a.email || "",
      profileName: a.profileName,
      role: a.role || "pool",
      headless: Boolean(a.headless),
      note: a.note || "",
      usage: a.usage || null,
      provider: a.provider || "gemini_web",
      supportsMcp: a.supportsMcp !== false,
      startUrl: a.startUrl || "",
      updatedAt: a.updatedAt || nowIso,
      nodeStates,
    };
  });
  return {
    hostNode: localNode,
    exportedAt: nowIso,
    accounts,
  };
}

/**
 * Merge account registry metadata + per-node statuses received from a peer cluster node.
 * - Unknown accounts are created locally as status='needs_auth' (never blocks peer's 'idle' status).
 * - Existing accounts NEVER have their local status, cooldown, usage, or nodeStates[localNode] overwritten.
 * - Remote node entries in nodeStates are merged by newest updatedAt timestamp.
 */
export function mergeAccountRegistry(remoteAccounts, options = {}) {
  if (!Array.isArray(remoteAccounts)) {
    return { hostNode: getLocalNodeName(), inserted: 0, updated: 0, total: listAccounts().length };
  }
  const localNode = getLocalNodeName();
  const remoteNodeHint = sanitizeNodeName(options.remoteNodeName || "");
  return withTransaction((db) => {
    const nowIso = new Date().toISOString();
    let inserted = 0;
    let updated = 0;

    for (const raw of remoteAccounts) {
      if (!raw || typeof raw !== "object") continue;
      const accountId = sanitizeId(raw.id || (raw.email ? String(raw.email).split("@")[0] : ""), "");
      if (!accountId) continue;

      const remoteStates = normalizeNodeStates(raw.nodeStates);
      if (remoteNodeHint && !remoteStates[remoteNodeHint] && raw.status) {
        const fallbackEntry = normalizeNodeStateEntry({
          status: raw.status,
          updatedAt: raw.updatedAt || nowIso,
        });
        if (fallbackEntry) remoteStates[remoteNodeHint] = fallbackEntry;
      }

      const existing = rowToAccount(db.prepare("SELECT * FROM accounts WHERE id = ?").get(accountId));
      if (!existing) {
        const resolvedProfile = sanitizeId(raw.profileName || `gw-${accountId}`, `gw-${accountId}`);
        const resolvedRole = ["pool", "worker", "controller", "both"].includes(raw.role) ? raw.role : "pool";
        const mergedStates = { ...remoteStates };
        mergedStates[localNode] = buildLocalNodeSnapshot({ status: "needs_auth" }, nowIso);
        const remoteUsageJson = raw.usage && typeof raw.usage === "object" ? JSON.stringify(raw.usage) : null;
        const resolvedStartUrl = sanitizeWorkerStartUrl(raw.startUrl);
        const inferredNewProvider = inferSpecializedProviderFromUrl(resolvedStartUrl);
        const resolvedProvider = isSpecializedProvider(raw.provider)
          ? raw.provider
          : inferredNewProvider || "gemini_web";
        const resolvedSupportsMcp = isSpecializedProvider(resolvedProvider)
          ? 0
          : typeof raw.supportsMcp === "boolean"
            ? (raw.supportsMcp ? 1 : 0)
            : 1;
        const rawInsertUpdatedMs = typeof raw.updatedAt === "string" && raw.updatedAt ? Date.parse(raw.updatedAt) : NaN;
        const insertUpdatedAt = Number.isFinite(rawInsertUpdatedMs) && rawInsertUpdatedMs > 0 ? raw.updatedAt : nowIso;
        db.prepare(`
          INSERT INTO accounts (
            id, email, profile_name, profile_dir, role, host_node, headless, status,
            cooldown_until, manual_cooldown, last_used_at, last_error, note, usage_json, node_states_json,
            provider, supports_mcp, start_url, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'needs_auth', NULL, 0, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          accountId,
          typeof raw.email === "string" ? raw.email.trim() : "",
          resolvedProfile,
          path.join(getProfilesBaseDir(), resolvedProfile),
          resolvedRole,
          localNode,
          raw.headless === false ? 0 : 1,
          typeof raw.note === "string" ? raw.note.trim() : "",
          remoteUsageJson,
          JSON.stringify(mergedStates),
          resolvedProvider,
          resolvedSupportsMcp,
          resolvedStartUrl,
          nowIso,
          insertUpdatedAt
        );
        inserted += 1;
        continue;
      }

      const mergedStates = withUpdatedLocalNodeState(existing.nodeStates, existing, existing.updatedAt || nowIso);
      let changed = false;
      for (const [peerNode, peerState] of Object.entries(remoteStates)) {
        if (peerNode === localNode) continue;
        const currentPeer = mergedStates[peerNode];
        const curMs = currentPeer?.updatedAt ? Date.parse(currentPeer.updatedAt) : -1;
        const incMs = peerState.updatedAt ? Date.parse(peerState.updatedAt) : 0;
        if (!currentPeer || (Number.isFinite(incMs) && incMs > curMs)) {
          mergedStates[peerNode] = peerState;
          changed = true;
        }
      }

      const nextEmail = existing.email || (typeof raw.email === "string" ? raw.email.trim() : "");
      const nextNote = existing.note || (typeof raw.note === "string" ? raw.note.trim() : "");
      const rawUpdatedMs = typeof raw.updatedAt === "string" && raw.updatedAt ? Date.parse(raw.updatedAt) : NaN;
      const existingUpdatedMs = typeof existing.updatedAt === "string" && existing.updatedAt ? Date.parse(existing.updatedAt) : NaN;
      const incomingIsNewer =
        Number.isFinite(rawUpdatedMs) &&
        rawUpdatedMs > 0 &&
        (!Number.isFinite(existingUpdatedMs) || rawUpdatedMs > existingUpdatedMs);
      const rawStartUrl = sanitizeWorkerStartUrl(raw.startUrl);
      const existingStartUrl = sanitizeWorkerStartUrl(existing.startUrl);
      const nextStartUrl = !existingStartUrl
        ? rawStartUrl
        : rawStartUrl && incomingIsNewer
          ? rawStartUrl
          : existingStartUrl;
      const incomingProvider = ["gemini_web", "gemini_enterprise", "aipass"].includes(raw.provider) ? raw.provider : null;
      const existingProvider = existing.provider || "gemini_web";
      const inferredProvider = inferSpecializedProviderFromUrl(nextStartUrl);
      // Guard against older cluster peers downgrading a newer specialized provider back to "gemini_web",
      // and gate specialized-vs-specialized switches on incomingIsNewer to avoid peer ping-pong.
      const nextProvider =
        incomingProvider && isSpecializedProvider(incomingProvider)
          ? isSpecializedProvider(existingProvider)
            ? (incomingIsNewer ? incomingProvider : existingProvider)
            : incomingProvider
          : isSpecializedProvider(existingProvider)
            ? existingProvider
            : inferredProvider || (incomingIsNewer && incomingProvider) || existingProvider;
      const nextSupportsMcp = isSpecializedProvider(nextProvider)
        ? false
        : incomingIsNewer && typeof raw.supportsMcp === "boolean"
          ? raw.supportsMcp
          : (existing.supportsMcp !== false);
      const rawProfile = typeof raw.profileName === "string" && raw.profileName.trim() ? sanitizeId(raw.profileName, "") : "";
      const nextProfileName = rawProfile && existing.status === "needs_auth" && incomingIsNewer ? rawProfile : existing.profileName;
      const nextProfileDir = nextProfileName !== existing.profileName
        ? path.join(getProfilesBaseDir(), nextProfileName)
        : existing.profileDir;
      const metaChanged =
        nextEmail !== existing.email ||
        nextNote !== existing.note ||
        nextProvider !== existing.provider ||
        nextSupportsMcp !== existing.supportsMcp ||
        nextStartUrl !== existing.startUrl ||
        nextProfileName !== existing.profileName;
      if (metaChanged) {
        changed = true;
      }
      const nextUpdatedAt = metaChanged && incomingIsNewer ? raw.updatedAt : (existing.updatedAt || nowIso);

      // Account-level quota LWW sync: newest checkedAt wins across all cluster nodes
      let nextUsage = existing.usage || null;
      if (raw.usage && typeof raw.usage === "object" && raw.usage.checkedAt) {
        const incCheckedMs = Date.parse(raw.usage.checkedAt);
        const curCheckedMs = existing.usage?.checkedAt ? Date.parse(existing.usage.checkedAt) : -1;
        if (Number.isFinite(incCheckedMs) && (!existing.usage || incCheckedMs > curCheckedMs)) {
          nextUsage = raw.usage;
          changed = true;
        }
      }

      if (changed) {
        db.prepare(`
          UPDATE accounts
          SET email = ?, note = ?, profile_name = ?, profile_dir = ?, usage_json = ?, node_states_json = ?, provider = ?, supports_mcp = ?, start_url = ?, updated_at = ?
          WHERE id = ?
        `).run(
          nextEmail,
          nextNote,
          nextProfileName,
          nextProfileDir,
          nextUsage ? JSON.stringify(nextUsage) : null,
          JSON.stringify(mergedStates),
          nextProvider,
          nextSupportsMcp ? 1 : 0,
          nextStartUrl,
          nextUpdatedAt,
          accountId
        );
        updated += 1;
      }
    }

    const total = db.prepare("SELECT COUNT(*) AS c FROM accounts").get().c;
    return { hostNode: localNode, inserted, updated, total };
  });
}

function appendEventInTx(db, taskId, type, message, extra = {}) {
  const now = new Date().toISOString();
  const info = db.prepare(`
    INSERT INTO task_events (task_id, type, message, extra_json, time)
    VALUES (?, ?, ?, ?, ?)
  `).run(taskId, type, String(message || "").slice(0, 600), JSON.stringify(extra || {}), now);

  const eventId = Number(info.lastInsertRowid);
  db.prepare("UPDATE tasks SET last_event_id = ?, updated_at = ? WHERE task_id = ?").run(eventId, now, taskId);

  // Trim old events beyond MAX_EVENTS_PER_TASK
  const count = db.prepare("SELECT COUNT(*) AS c FROM task_events WHERE task_id = ?").get(taskId).c;
  if (count > MAX_EVENTS_PER_TASK) {
    db.prepare(`
      DELETE FROM task_events
      WHERE task_id = ? AND event_id NOT IN (
        SELECT event_id FROM task_events WHERE task_id = ? ORDER BY event_id DESC LIMIT ?
      )
    `).run(taskId, taskId, MAX_EVENTS_PER_TASK);
  }

  return { eventId, time: now, type, message: String(message || "").slice(0, 600), ...extra };
}

function syncTaskToThreadInTx(db, task) {
  if (!task?.threadId) return;
  const th = db.prepare("SELECT * FROM threads WHERE thread_id = ?").get(task.threadId);
  if (!th) return;
  const now = new Date().toISOString();

  // Do not overwrite thread's active_tab_url if this was a compact-handoff task switching away
  if (!task.isHandoffCompact) {
    const nextAccId = task.assignedAccountId || th.active_account_id;
    const nextTabUrl = isGeminiThreadUrl(task.tabUrl) ? task.tabUrl.trim() : th.active_tab_url;
    db.prepare("UPDATE threads SET active_account_id = ?, active_tab_url = ?, updated_at = ? WHERE thread_id = ?")
      .run(nextAccId, nextTabUrl, now, task.threadId);
  } else {
    db.prepare("UPDATE threads SET updated_at = ? WHERE thread_id = ?").run(now, task.threadId);
  }

  const acc = task.assignedAccountId
    ? db.prepare("SELECT email FROM accounts WHERE id = ?").get(task.assignedAccountId)
    : null;

  const existingMsg = db.prepare("SELECT * FROM messages WHERE role = 'assistant' AND task_id = ?").get(task.taskId);
  if (existingMsg) {
    const nextText = task.resultSummary ? task.resultSummary : existingMsg.text || "";
    db.prepare(`
      UPDATE messages
      SET status = ?, account_id = ?, account_email = ?, result_source = ?,
          artifact_paths_json = ?, tab_url = ?, error = ?, text = ?, updated_at = ?
      WHERE seq = ?
    `).run(
      task.status,
      task.assignedAccountId || existingMsg.account_id,
      acc?.email || existingMsg.account_email || "",
      task.resultSource || existingMsg.result_source || null,
      JSON.stringify(Array.isArray(task.artifactPaths) ? task.artifactPaths : []),
      task.tabUrl || existingMsg.tab_url || null,
      task.error || null,
      nextText,
      now,
      existingMsg.seq
    );
  }
}

export function createThread({ title = "แชทใหม่", activeAccountId = null, linkedSessionId = "", origin = "dashboard" } = {}) {
  return withTransaction((db) => {
    const threadId = `th_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
    const now = new Date().toISOString();
    const cleanTitle = String(title || "แชทใหม่").trim().slice(0, 100) || "แชทใหม่";
    const accId = activeAccountId ? sanitizeId(activeAccountId) : null;
    const cleanSessionId = sanitizeSessionId(linkedSessionId);
    const cleanOrigin = origin === "gemini_chat" ? "gemini_chat" : "dashboard";
    db.prepare(`
      INSERT INTO threads (thread_id, title, active_account_id, active_tab_url, rolling_summary, summary_upto_seq, linked_session_id, origin, created_at, updated_at)
      VALUES (?, ?, ?, NULL, '', 0, ?, ?, ?, ?)
    `).run(threadId, cleanTitle, accId, cleanSessionId, cleanOrigin, now, now);
    return {
      threadId,
      title: cleanTitle,
      activeAccountId: accId,
      activeTabUrl: null,
      rollingSummary: "",
      summaryUptoSeq: 0,
      linkedSessionId: cleanSessionId,
      origin: cleanOrigin,
      messages: [],
      createdAt: now,
      updatedAt: now,
    };
  });
}

export function findOrCreateDelegatedThread({ nomsodSessionId = "", title = "", activeAccountId = null } = {}) {
  return withTransaction((db) => {
    const cleanSessionId = sanitizeSessionId(nomsodSessionId);
    const now = new Date().toISOString();
    const accId = activeAccountId ? sanitizeId(activeAccountId) : null;

    let existing = null;
    if (cleanSessionId) {
      existing = db
        .prepare("SELECT * FROM threads WHERE linked_session_id = ? ORDER BY updated_at DESC LIMIT 1")
        .get(cleanSessionId);
    } else {
      existing = db
        .prepare("SELECT * FROM threads WHERE origin = 'gemini_chat' AND (linked_session_id IS NULL OR linked_session_id = '') ORDER BY updated_at DESC LIMIT 1")
        .get();
    }

    if (existing) {
      if (accId) {
        db.prepare("UPDATE threads SET active_account_id = ?, updated_at = ? WHERE thread_id = ?")
          .run(accId, now, existing.thread_id);
      } else {
        db.prepare("UPDATE threads SET updated_at = ? WHERE thread_id = ?").run(now, existing.thread_id);
      }
      return {
        threadId: existing.thread_id,
        title: existing.title,
        activeAccountId: accId || existing.active_account_id || null,
        activeTabUrl: existing.active_tab_url || null,
        linkedSessionId: existing.linked_session_id || "",
        origin: existing.origin || "gemini_chat",
        reused: true,
      };
    }

    const threadId = `th_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
    const defaultTitle = cleanSessionId
      ? String(title || cleanSessionId).trim().slice(0, 100) || cleanSessionId
      : "งานจาก Gemini Chat";
    db.prepare(`
      INSERT INTO threads (thread_id, title, active_account_id, active_tab_url, rolling_summary, summary_upto_seq, linked_session_id, origin, created_at, updated_at)
      VALUES (?, ?, ?, NULL, '', 0, ?, 'gemini_chat', ?, ?)
    `).run(threadId, defaultTitle, accId, cleanSessionId, now, now);
    return {
      threadId,
      title: defaultTitle,
      activeAccountId: accId,
      activeTabUrl: null,
      linkedSessionId: cleanSessionId,
      origin: "gemini_chat",
      reused: false,
    };
  });
}

export function getThreadMeta(threadId) {
  if (!threadId) return null;
  const db = getDb();
  const th = db.prepare("SELECT * FROM threads WHERE thread_id = ?").get(threadId);
  if (!th) return null;
  return {
    threadId: th.thread_id,
    title: th.title,
    activeAccountId: th.active_account_id || null,
    activeTabUrl: th.active_tab_url || null,
    activeMode: th.active_mode === "chat" ? "chat" : "work",
    pinned: Boolean(th.pinned),
    archived: Boolean(th.archived),
    rollingSummary: th.rolling_summary || "",
    summaryUptoSeq: Number(th.summary_upto_seq) || 0,
    linkedSessionId: th.linked_session_id || "",
    origin: th.origin || "dashboard",
    createdAt: th.created_at,
    updatedAt: th.updated_at,
  };
}

export function deleteThread(threadId) {
  return withTransaction((db) => {
    const now = new Date().toISOString();
    const info = db.prepare("DELETE FROM threads WHERE thread_id = ?").run(threadId);
    db.prepare("INSERT OR REPLACE INTO deleted_threads (thread_id, deleted_at) VALUES (?, ?)").run(
      String(threadId),
      now,
    );
    const cutoff = new Date(Date.now() - 30 * 86_400_000).toISOString();
    db.prepare("DELETE FROM deleted_threads WHERE deleted_at < ?").run(cutoff);
    return info.changes > 0;
  });
}

export function deleteAllArchivedThreads() {
  return withTransaction((db) => {
    const now = new Date().toISOString();
    const rows = db.prepare("SELECT thread_id FROM threads WHERE archived = 1").all();
    const insTomb = db.prepare("INSERT OR REPLACE INTO deleted_threads (thread_id, deleted_at) VALUES (?, ?)");
    for (const r of rows) {
      insTomb.run(String(r.thread_id), now);
    }
    const info = db.prepare("DELETE FROM threads WHERE archived = 1").run();
    const cutoff = new Date(Date.now() - 30 * 86_400_000).toISOString();
    db.prepare("DELETE FROM deleted_threads WHERE deleted_at < ?").run(cutoff);
    return info.changes;
  });
}

function isTerminalMessageStatus(status) {
  return status === "done" || status === "failed" || status === "cancelled";
}

export function exportThreadsSnapshot({ limitThreads = 100, limitMessagesPerThread = 100 } = {}) {
  const db = getDb();
  const threadRows = db
    .prepare(
      `SELECT thread_id, title, active_account_id, active_tab_url, active_mode, pinned, archived, rolling_summary,
              summary_upto_seq, linked_session_id, origin, created_at, updated_at
       FROM threads
       ORDER BY pinned DESC, updated_at DESC
       LIMIT ?`,
    )
    .all(Math.max(1, Math.min(200, Number(limitThreads) || 100)));

  const msgLimit = Math.max(1, Math.min(300, Number(limitMessagesPerThread) || 100));
  const selectMsgs = db.prepare(
    `SELECT * FROM (
       SELECT id, seq, thread_id, role, task_id, account_id, account_email, status, text,
              result_source, artifact_paths_json, attachments_json, tab_url, error, created_at, updated_at
       FROM messages
       WHERE thread_id = ?
       ORDER BY seq DESC
       LIMIT ?
     ) ORDER BY created_at ASC, seq ASC`,
  );

  const threads = threadRows.map((th) => {
    const msgs = selectMsgs.all(th.thread_id, msgLimit).map((m) => ({
      id: m.id,
      threadId: m.thread_id,
      role: m.role,
      taskId: m.task_id || null,
      accountId: m.account_id || null,
      accountEmail: m.account_email || "",
      status: m.status || null,
      text: m.text || "",
      resultSource: m.result_source || null,
      artifactPaths: safeJsonParse(m.artifact_paths_json, []),
      attachments: safeJsonParse(m.attachments_json, []),
      tabUrl: m.tab_url || null,
      error: m.error || null,
      createdAt: m.created_at,
      updatedAt: m.updated_at,
    }));
    return {
      threadId: th.thread_id,
      title: th.title || "แชทใหม่",
      activeAccountId: th.active_account_id || null,
      activeTabUrl: th.active_tab_url || null,
      activeMode: th.active_mode === "chat" ? "chat" : "work",
      pinned: Boolean(th.pinned),
      archived: Boolean(th.archived),
      rollingSummary: th.rolling_summary || "",
      summaryUptoSeq: Number(th.summary_upto_seq || 0),
      linkedSessionId: th.linked_session_id || "",
      origin: th.origin || "dashboard",
      createdAt: th.created_at,
      updatedAt: th.updated_at,
      messages: msgs,
    };
  });

  const deletedThreads = db
    .prepare("SELECT thread_id, deleted_at FROM deleted_threads ORDER BY deleted_at DESC LIMIT 200")
    .all()
    .map((r) => ({ threadId: r.thread_id, deletedAt: r.deleted_at }));

  return {
    hostNode: getLocalNodeName(),
    exportedAt: new Date().toISOString(),
    threads,
    deletedThreads,
  };
}

export function mergeThreadsSnapshot(payload) {
  if (!payload || typeof payload !== "object") {
    return {
      hostNode: getLocalNodeName(),
      threadsAdded: 0,
      threadsUpdated: 0,
      messagesAdded: 0,
      messagesUpdated: 0,
      deletedApplied: 0,
    };
  }

  return withTransaction((db) => {
    const now = new Date().toISOString();
    let threadsAdded = 0;
    let threadsUpdated = 0;
    let messagesAdded = 0;
    let messagesUpdated = 0;
    let deletedApplied = 0;

    // 1. Apply deletion tombstones first
    const remoteDeleted = Array.isArray(payload.deletedThreads) ? payload.deletedThreads : [];
    for (const dt of remoteDeleted) {
      const threadId = String(dt?.threadId || "").trim();
      const deletedAt = String(dt?.deletedAt || "").trim();
      if (!threadId || !deletedAt) continue;

      const localTomb = db
        .prepare("SELECT deleted_at FROM deleted_threads WHERE thread_id = ?")
        .get(threadId);
      const effectiveDeletedAt =
        localTomb && String(localTomb.deleted_at) > deletedAt
          ? String(localTomb.deleted_at)
          : deletedAt;

      db.prepare("INSERT OR REPLACE INTO deleted_threads (thread_id, deleted_at) VALUES (?, ?)").run(
        threadId,
        effectiveDeletedAt,
      );

      const localThread = db
        .prepare("SELECT updated_at FROM threads WHERE thread_id = ?")
        .get(threadId);
      if (localThread && effectiveDeletedAt >= String(localThread.updated_at || "")) {
        db.prepare("DELETE FROM threads WHERE thread_id = ?").run(threadId);
        deletedApplied += 1;
      }
    }

    // 2. Merge threads & messages with logical LWW / CRDT rules
    const remoteThreads = Array.isArray(payload.threads) ? payload.threads : [];
    for (const rt of remoteThreads) {
      const threadId = String(rt?.threadId || "").trim();
      if (!threadId) continue;

      const remoteCreated = String(rt.createdAt || now);
      const remoteUpdated = String(rt.updatedAt || remoteCreated);

      // Respect local deletion tombstone if it is at least as new as the remote thread
      const localTomb = db
        .prepare("SELECT deleted_at FROM deleted_threads WHERE thread_id = ?")
        .get(threadId);
      if (localTomb && String(localTomb.deleted_at) >= remoteUpdated) {
        continue;
      }

      const localThread = db.prepare("SELECT * FROM threads WHERE thread_id = ?").get(threadId);
      if (!localThread) {
        db.prepare(
          `INSERT INTO threads (
             thread_id, title, active_account_id, active_tab_url, active_mode, pinned, archived, rolling_summary,
             summary_upto_seq, linked_session_id, origin, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          threadId,
          String(rt.title || "แชทใหม่").slice(0, 120),
          rt.activeAccountId || null,
          rt.activeTabUrl || null,
          rt.activeMode === "chat" ? "chat" : "work",
          rt.pinned ? 1 : 0,
          rt.archived ? 1 : 0,
          String(rt.rollingSummary || ""),
          Number(rt.summaryUptoSeq || 0),
          String(rt.linkedSessionId || ""),
          String(rt.origin || "dashboard"),
          remoteCreated,
          remoteUpdated,
        );
        threadsAdded += 1;
      } else {
        const localUpdated = String(localThread.updated_at || "");
        const remoteIsNewer = remoteUpdated > localUpdated;

        const nextTitle =
          remoteIsNewer && rt.title && (rt.title !== "แชทใหม่" || localThread.title === "แชทใหม่")
            ? String(rt.title).slice(0, 120)
            : localThread.title;
        const nextActiveAccount =
          remoteIsNewer && rt.activeAccountId
            ? rt.activeAccountId
            : localThread.active_account_id;
        const nextActiveTabUrl =
          remoteIsNewer && rt.activeTabUrl
            ? rt.activeTabUrl
            : localThread.active_tab_url;
        const nextActiveMode =
          remoteIsNewer && rt.activeMode
            ? (rt.activeMode === "chat" ? "chat" : "work")
            : (localThread.active_mode || "work");
        const nextPinned =
          remoteIsNewer && typeof rt.pinned === "boolean"
            ? (rt.pinned ? 1 : 0)
            : Number(localThread.pinned || 0);
        const nextArchived =
          remoteIsNewer && typeof rt.archived === "boolean"
            ? (rt.archived ? 1 : 0)
            : Number(localThread.archived || 0);
        const nextRollingSummary =
          rt.rollingSummary && (!localThread.rolling_summary || remoteIsNewer)
            ? String(rt.rollingSummary)
            : localThread.rolling_summary || "";
        const nextSummarySeq = Math.max(
          Number(localThread.summary_upto_seq || 0),
          Number(rt.summaryUptoSeq || 0),
        );
        const nextLinkedSession =
          rt.linkedSessionId && (!localThread.linked_session_id || remoteIsNewer)
            ? String(rt.linkedSessionId)
            : localThread.linked_session_id || "";
        const nextUpdatedAt = remoteIsNewer ? remoteUpdated : localUpdated;

        const changed =
          nextTitle !== localThread.title ||
          nextActiveAccount !== localThread.active_account_id ||
          nextActiveTabUrl !== localThread.active_tab_url ||
          nextActiveMode !== (localThread.active_mode || "work") ||
          nextPinned !== Number(localThread.pinned || 0) ||
          nextArchived !== Number(localThread.archived || 0) ||
          nextRollingSummary !== (localThread.rolling_summary || "") ||
          nextSummarySeq !== Number(localThread.summary_upto_seq || 0) ||
          nextLinkedSession !== (localThread.linked_session_id || "") ||
          nextUpdatedAt !== localUpdated;

        if (changed) {
          db.prepare(
            `UPDATE threads
             SET title = ?, active_account_id = ?, active_tab_url = ?, active_mode = ?, pinned = ?, archived = ?, rolling_summary = ?,
                 summary_upto_seq = ?, linked_session_id = ?, updated_at = ?
             WHERE thread_id = ?`,
          ).run(
            nextTitle,
            nextActiveAccount,
            nextActiveTabUrl,
            nextActiveMode,
            nextPinned,
            nextArchived,
            nextRollingSummary,
            nextSummarySeq,
            nextLinkedSession,
            nextUpdatedAt,
            threadId,
          );
          threadsUpdated += 1;
        }
      }

      // 3. Merge messages in chronological order (keyed by globally unique message.id)
      const remoteMsgs = (Array.isArray(rt.messages) ? rt.messages : [])
        .filter((m) => m && typeof m.id === "string" && m.id.trim())
        .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));

      for (const rm of remoteMsgs) {
        const msgId = rm.id.trim();
        const msgCreated = String(rm.createdAt || now);
        const msgUpdated = String(rm.updatedAt || msgCreated);
        const localMsg = db.prepare("SELECT * FROM messages WHERE id = ?").get(msgId);

        if (!localMsg) {
          db.prepare(
            `INSERT INTO messages (
               id, thread_id, role, task_id, account_id, account_email, status, text,
               result_source, artifact_paths_json, attachments_json, tab_url, error, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            msgId,
            threadId,
            String(rm.role || "user"),
            rm.taskId || null,
            rm.accountId || null,
            String(rm.accountEmail || ""),
            rm.status || null,
            String(rm.text || ""),
            rm.resultSource || null,
            JSON.stringify(Array.isArray(rm.artifactPaths) ? rm.artifactPaths : []),
            JSON.stringify(Array.isArray(rm.attachments) ? rm.attachments : []),
            rm.tabUrl || null,
            rm.error || null,
            msgCreated,
            msgUpdated,
          );
          messagesAdded += 1;
        } else {
          const localTerminal = isTerminalMessageStatus(localMsg.status);
          const remoteTerminal = isTerminalMessageStatus(rm.status);

          // Never overwrite a completed/terminal message with a stale running copy
          if (localTerminal && !remoteTerminal) continue;

          const shouldUpgrade =
            (!localTerminal && remoteTerminal) ||
            msgUpdated > String(localMsg.updated_at || "");

          if (!shouldUpgrade) continue;

          const nextText =
            typeof rm.text === "string" && rm.text.length > 0
              ? rm.text
              : localMsg.text || "";
          const nextStatus = rm.status || localMsg.status || null;
          const nextAccountId = rm.accountId || localMsg.account_id || null;
          const nextAccountEmail = rm.accountEmail || localMsg.account_email || "";
          const nextResultSource = rm.resultSource || localMsg.result_source || null;
          const nextArtifacts =
            Array.isArray(rm.artifactPaths) && rm.artifactPaths.length > 0
              ? JSON.stringify(rm.artifactPaths)
              : localMsg.artifact_paths_json || "[]";
          const nextAttachments =
            Array.isArray(rm.attachments) && rm.attachments.length > 0
              ? JSON.stringify(rm.attachments)
              : localMsg.attachments_json || "[]";
          const nextTabUrl = rm.tabUrl || localMsg.tab_url || null;
          const nextError = rm.error !== undefined ? rm.error : localMsg.error;
          const nextUpdatedAt =
            msgUpdated > String(localMsg.updated_at || "")
              ? msgUpdated
              : String(localMsg.updated_at || now);

          db.prepare(
            `UPDATE messages
             SET status = ?, text = ?, account_id = ?, account_email = ?,
                 result_source = ?, artifact_paths_json = ?, attachments_json = ?,
                 tab_url = ?, error = ?, updated_at = ?
             WHERE id = ?`,
          ).run(
            nextStatus,
            nextText,
            nextAccountId,
            nextAccountEmail,
            nextResultSource,
            nextArtifacts,
            nextAttachments,
            nextTabUrl,
            nextError,
            nextUpdatedAt,
            msgId,
          );
          messagesUpdated += 1;
        }
      }
    }

    const cutoff = new Date(Date.now() - 30 * 86_400_000).toISOString();
    db.prepare("DELETE FROM deleted_threads WHERE deleted_at < ?").run(cutoff);

    return {
      hostNode: getLocalNodeName(),
      threadsAdded,
      threadsUpdated,
      messagesAdded,
      messagesUpdated,
      deletedApplied,
    };
  });
}

export function appendThreadMessage(threadId, message) {
  return withTransaction((db) => {
    const th = db.prepare("SELECT * FROM threads WHERE thread_id = ?").get(threadId);
    if (!th) return null;
    const now = new Date().toISOString();
    const id = message.id || `m_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
    const info = db.prepare(`
      INSERT INTO messages (
        id, thread_id, role, task_id, account_id, account_email, status, text,
        result_source, artifact_paths_json, attachments_json, tab_url, error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      threadId,
      message.role || "user",
      message.taskId || null,
      message.accountId || null,
      message.accountEmail || "",
      message.status || null,
      message.text || "",
      message.resultSource || null,
      JSON.stringify(Array.isArray(message.artifactPaths) ? message.artifactPaths : []),
      JSON.stringify(Array.isArray(message.attachments) ? message.attachments : []),
      message.tabUrl || null,
      message.error || null,
      now,
      now
    );

    if (message.role === "user") {
      const userCount = db.prepare("SELECT COUNT(*) AS c FROM messages WHERE thread_id = ? AND role = 'user'").get(threadId).c;
      if (userCount === 1) {
        const clean = String(message.text || "").replace(/\s+/g, " ").trim();
        if (clean) {
          db.prepare("UPDATE threads SET title = ?, updated_at = ? WHERE thread_id = ?")
            .run(clean.slice(0, 60), now, threadId);
        } else {
          db.prepare("UPDATE threads SET updated_at = ? WHERE thread_id = ?").run(now, threadId);
        }
      } else {
        db.prepare("UPDATE threads SET updated_at = ? WHERE thread_id = ?").run(now, threadId);
      }
    } else {
      db.prepare("UPDATE threads SET updated_at = ? WHERE thread_id = ?").run(now, threadId);
    }

    return rowToMessage(db.prepare("SELECT * FROM messages WHERE seq = ?").get(info.lastInsertRowid));
  });
}

export function updateThreadMeta(threadId, patch) {
  return withTransaction((db) => {
    const th = db.prepare("SELECT * FROM threads WHERE thread_id = ?").get(threadId);
    if (!th) return null;
    const now = new Date().toISOString();
    const nextTitle = patch.title !== undefined ? String(patch.title).slice(0, 100) : th.title;
    const nextAcc = patch.activeAccountId !== undefined ? patch.activeAccountId : th.active_account_id;
    const nextUrl = patch.activeTabUrl !== undefined ? patch.activeTabUrl : th.active_tab_url;
    const nextMode = patch.activeMode !== undefined ? (patch.activeMode === "chat" ? "chat" : "work") : (th.active_mode || "work");
    const nextArchived = patch.archived !== undefined ? (patch.archived ? 1 : 0) : Number(th.archived || 0);
    const nextPinned = nextArchived ? 0 : (patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : Number(th.pinned || 0));
    const nextSummary = patch.rollingSummary !== undefined ? String(patch.rollingSummary || "") : th.rolling_summary;
    const nextUpto = patch.summaryUptoSeq !== undefined ? Number(patch.summaryUptoSeq) : th.summary_upto_seq;
    const nextLinkedSession =
      patch.linkedSessionId !== undefined
        ? sanitizeSessionId(patch.linkedSessionId)
        : th.linked_session_id || "";

    db.prepare(`
      UPDATE threads
      SET title = ?, active_account_id = ?, active_tab_url = ?, active_mode = ?, pinned = ?, archived = ?, rolling_summary = ?, summary_upto_seq = ?, linked_session_id = ?, updated_at = ?
      WHERE thread_id = ?
    `).run(nextTitle, nextAcc, nextUrl, nextMode, nextPinned, nextArchived, nextSummary, nextUpto, nextLinkedSession, now, threadId);

    return {
      threadId,
      title: nextTitle,
      activeAccountId: nextAcc,
      activeTabUrl: nextUrl,
      activeMode: nextMode,
      pinned: Boolean(nextPinned),
      archived: Boolean(nextArchived),
      rollingSummary: nextSummary,
      summaryUptoSeq: nextUpto,
      linkedSessionId: nextLinkedSession,
      updatedAt: now,
    };
  });
}

export function getLatestThreadMessageSeq(threadId) {
  const db = getDb();
  const row = db.prepare("SELECT MAX(seq) AS maxSeq FROM messages WHERE thread_id = ?").get(threadId);
  return Number(row?.maxSeq) || 0;
}

/**
 * Rich, structured context handoff builder for account switches:
 * - Includes the thread's rollingSummary (generated via Compact Handoff if available)
 * - Plus recent completed turns after summary_upto_seq (up to maxChars = 14,000, preserving newlines/code)
 * - Properly excludes the current turn's own user prompt / running task so mid-task failover never duplicates it.
 */
export function collectThreadHandoffAttachments(threadId, { maxFiles = 3 } = {}) {
  if (!threadId) return [];
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT attachments_json, text FROM messages
       WHERE thread_id = ?
         AND (role = 'user' OR (role = 'assistant' AND status = 'done'))
       ORDER BY seq DESC
       LIMIT 16`
    )
    .all(threadId);

  const seen = new Set();
  const names = [];
  for (const r of rows) {
    if (names.length >= maxFiles) break;
    const atts = safeJsonParse(r.attachments_json, []);
    if (Array.isArray(atts)) {
      for (const a of atts) {
        const fname = a?.storedName ? path.basename(String(a.storedName)) : null;
        if (fname && !seen.has(fname)) {
          seen.add(fname);
          names.push(fname);
          if (names.length >= maxFiles) break;
        }
      }
    }
    if (names.length >= maxFiles) break;
    const text = String(r.text || "");
    const matches = text.match(/\/api\/uploads\/([a-zA-Z0-9._-]+)/g) || [];
    for (const m of matches) {
      const fname = path.basename(m);
      if (fname && !seen.has(fname)) {
        seen.add(fname);
        names.push(fname);
        if (names.length >= maxFiles) break;
      }
    }
  }
  return names;
}

export function buildThreadHandoffContext(
  threadId,
  { maxMessages = 10, maxChars = 14000, excludeTaskId = null, excludeLastUser = false } = {}
) {
  const db = getDb();
  const th = db.prepare("SELECT * FROM threads WHERE thread_id = ?").get(threadId);
  if (!th) return "";

  const linkedSessionId = String(th.linked_session_id || "").trim();
  const rolling = String(th.rolling_summary || "").trim();
  const uptoSeq = Number(th.summary_upto_seq) || 0;

  // Find the seq of the running/excluded task's assistant message (and the user message right before it)
  let cutoffSeq = Number.MAX_SAFE_INTEGER;
  if (excludeTaskId) {
    const taskMsg = db.prepare("SELECT seq FROM messages WHERE thread_id = ? AND task_id = ? LIMIT 1").get(threadId, excludeTaskId);
    if (taskMsg) {
      // Also exclude the immediately preceding user message (the prompt for this same task)
      const prevUser = db.prepare(
        "SELECT seq FROM messages WHERE thread_id = ? AND role = 'user' AND seq < ? ORDER BY seq DESC LIMIT 1"
      ).get(threadId, taskMsg.seq);
      cutoffSeq = prevUser ? Number(prevUser.seq) : Number(taskMsg.seq);
    }
  } else if (excludeLastUser) {
    const lastUser = db.prepare(
      "SELECT seq FROM messages WHERE thread_id = ? AND role = 'user' ORDER BY seq DESC LIMIT 1"
    ).get(threadId);
    if (lastUser) cutoffSeq = Number(lastUser.seq);
  }

  // Lean Core Session Pointer Handoff: when bound to a Nomsod MCP Core session,
  // avoid duplicating 14k chars of history — point the new worker directly to Core `get_session`
  // plus only the last 2 turns (capped at 2,000 chars) for immediate conversational continuity.
  if (linkedSessionId) {
    const recentRows = db.prepare(`
      SELECT * FROM messages
      WHERE thread_id = ?
        AND seq < ?
        AND (role = 'user' OR (role = 'assistant' AND status = 'done'))
        AND LENGTH(TRIM(text)) > 0
      ORDER BY seq DESC
      LIMIT 2
    `).all(threadId, cutoffSeq).reverse();

    const parts = [
      "[NOMSOD SESSION POINTER HANDOFF]",
      `@Nomsod Mcp ทำต่อจาก session "${linkedSessionId}" — กรุณาเรียก get_session(sessionId="${linkedSessionId}") เพื่อดึงบริบทล่าสุดและไฟล์ที่เกี่ยวข้องของงานนี้ก่อนดำเนินการต่อ`,
    ];
    if (recentRows.length) {
      let rem = 2000;
      parts.push("", "## Last 2 Turns (Quick Cue)");
      for (const r of recentRows) {
        if (rem <= 100) break;
        const who = r.role === "user" ? "User" : `Assistant (${r.account_id || "worker"})`;
        let body = String(r.text || "").trim();
        const perCap = Math.min(rem, 950);
        if (body.length > perCap) body = `${body.slice(0, perCap)}...(truncated)`;
        rem -= body.length;
        parts.push(`### ${who}\n${body}`);
      }
    }
    parts.push("", "[END HANDOFF]");
    return parts.join("\n");
  }

  const rows = db.prepare(`
    SELECT * FROM messages
    WHERE thread_id = ?
      AND seq > ?
      AND seq < ?
      AND (role = 'user' OR (role = 'assistant' AND status = 'done'))
      AND LENGTH(TRIM(text)) > 0
    ORDER BY seq DESC
    LIMIT ?
  `).all(threadId, uptoSeq, cutoffSeq, maxMessages).reverse();

  if (!rolling && !rows.length) return "";

  const parts = [
    "[CONTEXT HANDOFF FROM PREVIOUS ACCOUNT IN THIS CHAT ROOM]",
    "The previous worker account switched or reached its quota. Continue seamlessly in the same conversation context:",
  ];

  let budget = maxChars;
  if (rolling) {
    const clippedRolling = rolling.slice(0, Math.floor(maxChars * 0.55));
    parts.push("", "## Prior Compacted Summary", clippedRolling);
    budget -= clippedRolling.length;
  }

  if (rows.length && budget > 400) {
    const perMsgBudget = Math.max(600, Math.floor(budget / rows.length));
    parts.push("", "## Recent Turns");
    for (const r of rows) {
      const who = r.role === "user" ? "User" : `Assistant (${r.account_id || "worker"})`;
      let body = String(r.text || "").trim();
      if (body.length > perMsgBudget) {
        body = `${body.slice(0, perMsgBudget)}\n...(truncated for handoff)`;
      }
      parts.push(`### ${who}\n${body}`);
    }
  }

  parts.push("", "[END HANDOFF]");
  return parts.join("\n");
}

export function getThreadWithLiveEvents(threadId, { limit = 30, beforeSeq = null } = {}) {
  const db = getDb();
  const th = db.prepare("SELECT * FROM threads WHERE thread_id = ?").get(threadId);
  if (!th) return null;

  const safeLimit = Math.max(1, Math.min(Number(limit) || 30, 200));
  const totalMessages = db.prepare("SELECT COUNT(*) AS c FROM messages WHERE thread_id = ?").get(threadId).c;

  let rows;
  if (Number.isInteger(beforeSeq) && beforeSeq > 0) {
    rows = db.prepare(`
      SELECT * FROM messages
      WHERE thread_id = ? AND seq < ?
      ORDER BY seq DESC
      LIMIT ?
    `).all(threadId, beforeSeq, safeLimit).reverse();
  } else {
    rows = db.prepare(`
      SELECT * FROM messages
      WHERE thread_id = ?
      ORDER BY seq DESC
      LIMIT ?
    `).all(threadId, safeLimit).reverse();
  }

  const oldestSeq = rows.length ? Number(rows[0].seq) : null;
  const newestSeq = rows.length ? Number(rows[rows.length - 1].seq) : null;
  const olderCount = oldestSeq
    ? db.prepare("SELECT COUNT(*) AS c FROM messages WHERE thread_id = ? AND seq < ?").get(threadId, oldestSeq).c
    : 0;

  const isRunning = Boolean(
    db.prepare("SELECT 1 FROM tasks WHERE thread_id = ? AND status = 'running' LIMIT 1").get(threadId)
  );

  const taskStmt = db.prepare("SELECT * FROM tasks WHERE task_id = ?");
  const lastEvStmt = db.prepare("SELECT type, message FROM task_events WHERE task_id = ? ORDER BY event_id DESC LIMIT 1");

  const messages = rows.map((r) => {
    const m = rowToMessage(r);
    if (m.role === "assistant" && m.taskId) {
      const tRow = taskStmt.get(m.taskId);
      if (tRow) {
        const t = rowToTask(tRow);
        const latestEv = lastEvStmt.get(m.taskId);
        return {
          ...m,
          status: t.status,
          text: t.resultSummary || m.text || "",
          error: t.error || m.error || null,
          resultSource: t.resultSource || m.resultSource || null,
          selectedModel: t.selectedModel || tRow.selected_model || null,
          thinkingEffort: normalizeThinkingEffort(t.thinkingEffort ?? tRow.thinking_effort),
          artifactPaths: t.artifactPaths?.length ? t.artifactPaths : m.artifactPaths,
          tabUrl: t.tabUrl || m.tabUrl || null,
          updatedAt: t.updatedAt && t.updatedAt > (m.updatedAt || "") ? t.updatedAt : m.updatedAt,
          latestEvent: latestEv ? `${latestEv.type}: ${latestEv.message}` : null,
        };
      }
    }
    return m;
  });

  return {
    threadId: th.thread_id,
    title: th.title,
    activeAccountId: th.active_account_id || null,
    activeTabUrl: th.active_tab_url || null,
    activeMode: th.active_mode === "chat" ? "chat" : "work",
    pinned: Boolean(th.pinned),
    archived: Boolean(th.archived),
    rollingSummary: th.rolling_summary || "",
    summaryUptoSeq: Number(th.summary_upto_seq) || 0,
    linkedSessionId: th.linked_session_id || "",
    origin: th.origin || "dashboard",
    isRunning,
    totalMessages,
    hasMore: olderCount > 0,
    remainingOlder: olderCount,
    oldestSeq,
    newestSeq,
    createdAt: th.created_at,
    updatedAt: th.updated_at,
    messages,
  };
}

export function listThreadsCompact(limit = 50) {
  const db = getDb();
  const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 200));
  const rows = db.prepare(`
    SELECT t.*,
      (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.thread_id) AS msg_count,
      (SELECT text FROM messages m WHERE m.thread_id = t.thread_id ORDER BY m.seq DESC LIMIT 1) AS last_text,
      (SELECT 1 FROM tasks tk WHERE tk.thread_id = t.thread_id AND tk.status = 'running' LIMIT 1) AS is_running
    FROM threads t
    ORDER BY t.pinned DESC, t.updated_at DESC
    LIMIT ?
  `).all(safeLimit);

  return rows.map((r) => ({
    threadId: r.thread_id,
    title: r.title,
    pinned: Boolean(r.pinned),
    archived: Boolean(r.archived),
    activeAccountId: r.active_account_id || null,
    activeTabUrl: r.active_tab_url || null,
    linkedSessionId: r.linked_session_id || "",
    origin: r.origin || "dashboard",
    messageCount: Number(r.msg_count) || 0,
    isRunning: Boolean(r.is_running),
    lastPreview: r.last_text ? String(r.last_text).slice(0, 80) : "",
    updatedAt: r.updated_at,
  }));
}

export function createTask({
  title,
  prompt,
  accountId,
  threadId = null,
  resumeTabUrl = null,
  attachments = [],
  mentionNomsod = true,
  isHandoffCompact = false,
  controllerAccountId,
  controllerEmail,
  controllerChatUrl,
  wakeOnComplete = false,
  nomsodSessionId,
  selectedModel = null,
  thinkingEffort = null,
  headless,
  timeoutSec,
  maxRetries = 2,
  notifyTelegram = true,
}) {
  return withTransaction((db) => {
    const maxConcurrent = getMaxConcurrentWorkers();
    const runningNow = Number(db.prepare("SELECT COUNT(*) AS c FROM tasks WHERE status = 'running'").get()?.c) || 0;
    if (runningNow >= maxConcurrent) {
      const err = new Error(
        `ถึงขีดจำกัด Worker พร้อมกันแล้ว (${runningNow}/${maxConcurrent}) — กรุณารอให้งานที่รันอยู่เสร็จก่อน หรือปรับ GEMINI_MAX_CONCURRENT_WORKERS`
      );
      err.statusCode = 429;
      throw err;
    }
    const taskId = `gw_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
    const now = new Date().toISOString();

    let resolvedCtrlId = controllerAccountId ? sanitizeId(controllerAccountId) : null;
    let resolvedCtrlEmail = typeof controllerEmail === "string" && controllerEmail.trim() ? controllerEmail.trim() : null;

    if (!resolvedCtrlId && resolvedCtrlEmail) {
      const byEmail = db.prepare("SELECT id FROM accounts WHERE LOWER(email) = LOWER(?) LIMIT 1").get(resolvedCtrlEmail);
      if (byEmail) resolvedCtrlId = byEmail.id;
    } else if (resolvedCtrlId && !resolvedCtrlEmail) {
      const acc = db.prepare("SELECT email FROM accounts WHERE id = ?").get(resolvedCtrlId);
      if (acc) resolvedCtrlEmail = acc.email || null;
    }

    const ctrlRegistered = Boolean(resolvedCtrlId && db.prepare("SELECT 1 FROM accounts WHERE id = ?").get(resolvedCtrlId));
    const cleanResumeUrl = isGeminiThreadUrl(resumeTabUrl) ? resumeTabUrl.trim() : null;
    const cleanAttachments = Array.isArray(attachments) ? attachments.filter((x) => typeof x === "string" && x.trim()) : [];

    db.prepare(`
      INSERT INTO tasks (
        task_id, thread_id, resume_tab_url, title, prompt, dispatched_prompt, attachments_json,
        mention_nomsod, is_handoff_compact, assigned_account_id, controller_account_id,
        controller_email, controller_chat_url, wake_on_complete, can_auto_wake_controller,
        tried_account_ids_json, attempt, max_retries, notify_telegram, nomsod_session_id, selected_model, thinking_effort,
        headless, timeout_sec, runner_pid, chrome_pid, status, result_summary, result_source,
        artifact_paths_json, error, tab_url, last_event_id, created_at, started_at, updated_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'running', '', NULL, '[]', NULL, NULL, 0, ?, ?, ?, NULL)
    `).run(
      taskId,
      threadId || null,
      cleanResumeUrl,
      String(title || prompt || "").trim().slice(0, 120),
      String(prompt || "").trim(),
      JSON.stringify(cleanAttachments),
      mentionNomsod === false ? 0 : 1,
      isHandoffCompact ? 1 : 0,
      accountId,
      resolvedCtrlId,
      resolvedCtrlEmail,
      typeof controllerChatUrl === "string" && controllerChatUrl.trim() ? controllerChatUrl.trim() : null,
      wakeOnComplete ? 1 : 0,
      wakeOnComplete && ctrlRegistered && controllerChatUrl ? 1 : 0,
      JSON.stringify([accountId]),
      Math.max(0, Math.min(Number(maxRetries) || 0, 5)),
      notifyTelegram !== false ? 1 : 0,
      nomsodSessionId || null,
      typeof selectedModel === "string" && selectedModel.trim() ? selectedModel.trim().slice(0, 80) : null,
      normalizeThinkingEffort(thinkingEffort),
      headless === false ? 0 : 1,
      Number(timeoutSec) || 300,
      now,
      now,
      now
    );

    appendEventInTx(db, taskId, "dispatched", `Dispatched to worker account "${accountId}"`);

    // Prune oldest non-running tasks beyond MAX_TASKS_KEPT (and clean up their log files)
    const oldRows = db.prepare(`
      SELECT task_id FROM tasks
      WHERE status != 'running'
      ORDER BY created_at DESC
      LIMIT -1 OFFSET ?
    `).all(MAX_TASKS_KEPT);
    for (const old of oldRows) {
      db.prepare("DELETE FROM tasks WHERE task_id = ?").run(old.task_id);
      try {
        const logFile = path.join(getLogsDir(), `${old.task_id}.log`);
        if (fs.existsSync(logFile)) fs.unlinkSync(logFile);
      } catch {
        // ignore
      }
    }

    return rowToTask(db.prepare("SELECT * FROM tasks WHERE task_id = ?").get(taskId));
  });
}

export function addTaskEvent(taskId, type, message, extra = {}) {
  return withTransaction((db) => {
    const exists = db.prepare("SELECT 1 FROM tasks WHERE task_id = ?").get(taskId);
    if (!exists) return null;
    return appendEventInTx(db, taskId, type, message, extra);
  });
}

export function updateTask(taskId, patch, eventNote) {
  return withTransaction((db) => {
    const existing = rowToTask(db.prepare("SELECT * FROM tasks WHERE task_id = ?").get(taskId));
    if (!existing) return null;

    // Unlimited resultSummary storage — never truncate full responses!
    const next = { ...existing, ...patch, updatedAt: new Date().toISOString() };
    db.prepare(`
      UPDATE tasks SET
        resume_tab_url = ?,
        dispatched_prompt = ?,
        attachments_json = ?,
        assigned_account_id = ?,
        tried_account_ids_json = ?,
        attempt = ?,
        nomsod_session_id = ?,
        runner_pid = ?,
        chrome_pid = ?,
        status = ?,
        result_summary = ?,
        result_source = ?,
        artifact_paths_json = ?,
        error = ?,
        tab_url = ?,
        started_at = ?,
        updated_at = ?,
        completed_at = ?
      WHERE task_id = ?
    `).run(
      next.resumeTabUrl || null,
      next.dispatchedPrompt || null,
      JSON.stringify(Array.isArray(next.attachments) ? next.attachments : []),
      next.assignedAccountId || null,
      JSON.stringify(Array.isArray(next.triedAccountIds) ? next.triedAccountIds : []),
      Number(next.attempt) || 1,
      next.nomsodSessionId || null,
      Number.isInteger(next.runnerPid) ? next.runnerPid : null,
      Number.isInteger(next.chromePid) ? next.chromePid : null,
      next.status,
      next.resultSummary || "",
      next.resultSource || null,
      JSON.stringify(Array.isArray(next.artifactPaths) ? next.artifactPaths : []),
      next.error || null,
      next.tabUrl || null,
      next.startedAt || existing.startedAt || existing.createdAt,
      next.updatedAt,
      next.completedAt || null,
      taskId
    );

    if (eventNote) {
      appendEventInTx(db, taskId, patch.status || "update", eventNote);
    }
    const updated = rowToTask(db.prepare("SELECT * FROM tasks WHERE task_id = ?").get(taskId));
    syncTaskToThreadInTx(db, updated);
    return updated;
  });
}

export function getTaskCompact(taskId, { afterEventId, includeEvents = false } = {}) {
  const db = getDb();
  const task = rowToTask(db.prepare("SELECT * FROM tasks WHERE task_id = ?").get(taskId));
  if (!task) return null;

  const out = {
    taskId: task.taskId,
    threadId: task.threadId,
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
    attachments: task.attachments,
    error: task.error,
    tabUrl: task.tabUrl,
    lastEventId: task.lastEventId,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    completedAt: task.completedAt,
  };

  if (includeEvents || typeof afterEventId === "number") {
    const cursor = typeof afterEventId === "number" ? afterEventId : 0;
    out.events = db.prepare(`
      SELECT event_id, time, type, message, extra_json
      FROM task_events
      WHERE task_id = ? AND event_id > ?
      ORDER BY event_id ASC
    `).all(taskId, cursor).map((e) => ({
      eventId: Number(e.event_id),
      time: e.time,
      type: e.type,
      message: e.message,
      ...safeJsonParse(e.extra_json, {}),
    }));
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

export function getMaxTabsPerAccount() {
  const raw = Number(process.env.NOMSOD_WORKERS_MAX_TABS_PER_ACCOUNT);
  if (Number.isFinite(raw) && raw >= 1) return Math.min(Math.floor(raw), 5);
  return 3;
}

export function getMaxConcurrentWorkers() {
  const raw = Number(process.env.GEMINI_MAX_CONCURRENT_WORKERS);
  if (Number.isFinite(raw) && raw >= 1) return Math.min(Math.floor(raw), 15);
  return 6;
}

export function countRunningTasks() {
  const db = getDb();
  const row = db.prepare("SELECT COUNT(*) AS c FROM tasks WHERE status = 'running'").get();
  return Number(row?.c) || 0;
}

export function countRunningTasksForAccount(accountId, excludeTaskId = null) {
  if (!accountId) return 0;
  const db = getDb();
  const id = sanitizeId(accountId);
  const row = excludeTaskId
    ? db
        .prepare("SELECT COUNT(*) AS c FROM tasks WHERE status = 'running' AND assigned_account_id = ? AND task_id != ?")
        .get(id, String(excludeTaskId))
    : db
        .prepare("SELECT COUNT(*) AS c FROM tasks WHERE status = 'running' AND assigned_account_id = ?")
        .get(id);
  return Number(row?.c) || 0;
}

export function listRunningAccountsForProfileDir(profileDir, excludeAccountId = null) {
  const target = canonicalProfileDir(profileDir);
  if (!target) return [];
  const excludedId = excludeAccountId ? sanitizeId(excludeAccountId) : null;
  const db = getDb();
  const siblings = listAccounts().filter(
    (a) => a.id !== excludedId && canonicalProfileDir(a.profileDir) === target
  );
  const busy = [];
  for (const acc of siblings) {
    const row = db
      .prepare("SELECT COUNT(*) AS c FROM tasks WHERE status = 'running' AND assigned_account_id = ?")
      .get(acc.id);
    if (acc.status === "busy" || (Number(row?.c) || 0) > 0) {
      busy.push(acc.id);
    }
  }
  return busy;
}

export function listRunningRemoteTasks() {
  const db = getDb();
  return db
    .prepare("SELECT task_id, result_source FROM tasks WHERE status = 'running' AND result_source LIKE 'remote:%:%'")
    .all()
    .map((r) => ({ taskId: r.task_id, resultSource: r.result_source }));
}

export function getWorkerHealthReport({ stalledMs = 180_000, needsYouWindowMs = 6 * 3600_000 } = {}) {
  const db = getDb();
  const nowMs = Date.now();
  const safeStalledMs = Math.max(30_000, Number(stalledMs) || 180_000);
  const runningRows = db.prepare("SELECT * FROM tasks WHERE status = 'running' ORDER BY updated_at ASC").all();
  const lastEvStmt = db.prepare("SELECT MAX(time) AS last_time FROM task_events WHERE task_id = ?");

  const working = [];
  const stalled = [];
  const zombie = [];

  for (const r of runningRows) {
    const t = rowToTask(r);
    const evRow = lastEvStmt.get(t.taskId);
    const evMs = evRow?.last_time ? Date.parse(evRow.last_time) : NaN;
    const updMs = Date.parse(t.updatedAt || t.createdAt);
    const lastMs = Math.max(Number.isFinite(evMs) ? evMs : 0, Number.isFinite(updMs) ? updMs : 0) || nowMs;
    const lastIso = new Date(lastMs).toISOString();
    const ageSec = Math.max(0, Math.round((nowMs - lastMs) / 1000));
    const pidAlive = t.runnerPid ? isProcessAlive(t.runnerPid) : false;

    const item = {
      taskId: t.taskId,
      threadId: t.threadId,
      title: t.title,
      assignedAccountId: t.assignedAccountId,
      runnerPid: t.runnerPid,
      status: t.status,
      idleSec: ageSec,
      updatedAt: lastIso,
    };

    if (t.runnerPid && !pidAlive) {
      zombie.push({ ...item, health: "zombie", reason: `Runner PID ${t.runnerPid} is not alive` });
    } else if (!t.runnerPid && !String(t.resultSource || "").startsWith("remote:") && ageSec >= 15) {
      zombie.push({ ...item, health: "zombie", reason: `No runner PID attached after ${ageSec}s` });
    } else if (nowMs - lastMs >= safeStalledMs) {
      stalled.push({ ...item, health: "stalled", reason: `No progress for ${ageSec}s` });
    } else {
      working.push({ ...item, health: "working" });
    }
  }

  const cutoffIso = new Date(nowMs - needsYouWindowMs).toISOString();
  const recentProblemRows = db
    .prepare(
      `SELECT t.* FROM tasks t
       LEFT JOIN threads th ON th.thread_id = t.thread_id
       WHERE t.status IN ('blocked', 'failed')
         AND t.updated_at >= ?
         AND (t.thread_id IS NULL OR (th.thread_id IS NOT NULL AND COALESCE(th.archived, 0) = 0))
       ORDER BY t.updated_at DESC LIMIT 20`
    )
    .all(cutoffIso);

  const newerActiveOrDoneStmt = db.prepare(
    `SELECT 1 FROM tasks WHERE thread_id = ? AND status IN ('done', 'running') AND updated_at > ? LIMIT 1`
  );
  const seenThreads = new Set();
  const needsYou = [];
  for (const r of recentProblemRows) {
    const t = rowToTask(r);
    if (t.threadId) {
      if (seenThreads.has(t.threadId)) continue;
      if (newerActiveOrDoneStmt.get(t.threadId, t.updatedAt)) continue;
      seenThreads.add(t.threadId);
    }
    needsYou.push({
      taskId: t.taskId,
      threadId: t.threadId,
      title: t.title,
      assignedAccountId: t.assignedAccountId,
      status: t.status,
      health: "needs_you",
      error: t.error || null,
      updatedAt: t.updatedAt,
    });
  }

  const allAccounts = listAccounts();
  let readyAccounts = 0;
  let idleAccounts = 0;
  for (const a of allAccounts) {
    let eff = a.status;
    if (a.status === "cooldown" && a.cooldownUntil && Date.parse(a.cooldownUntil) <= nowMs) {
      eff = "idle";
    }
    if (eff === "idle") {
      idleAccounts += 1;
      readyAccounts += 1;
    } else if (eff === "busy") {
      readyAccounts += 1;
    }
  }

  return {
    maxConcurrent: getMaxConcurrentWorkers(),
    runningCount: runningRows.length,
    totalAccounts: allAccounts.length,
    readyAccounts,
    idleAccounts,
    counts: {
      working: working.length,
      stalled: stalled.length,
      zombie: zombie.length,
      needsYou: needsYou.length,
    },
    working,
    stalled,
    zombie,
    needsYou,
  };
}

export function getPoolBoard(limitTasks = 15, options = {}) {
  const db = getDb();
  const nowMs = Date.now();
  const localNode = getLocalNodeName();
  const onlinePeerNodes = options?.onlinePeerNodes instanceof Set ? options.onlinePeerNodes : null;
  const activeCtrlCutoffIso = new Date(nowMs - 30 * 60 * 1000).toISOString();
  const runningTaskRows = db
    .prepare("SELECT assigned_account_id, controller_account_id, controller_email FROM tasks WHERE status = 'running'")
    .all();
  const recentCtrlRows = db
    .prepare(
      `SELECT controller_account_id, controller_email FROM tasks
       WHERE (controller_account_id IS NOT NULL OR controller_email IS NOT NULL)
         AND (status = 'running' OR created_at >= ?)`
    )
    .all(activeCtrlCutoffIso);

  const activeWorkerIds = new Set(runningTaskRows.map((r) => r.assigned_account_id).filter(Boolean));
  const activeCtrlIds = new Set(recentCtrlRows.map((r) => r.controller_account_id).filter(Boolean));
  const activeCtrlEmails = new Set(
    recentCtrlRows
      .map((r) => (r.controller_email ? String(r.controller_email).trim().toLowerCase() : ""))
      .filter(Boolean)
  );

  const accounts = listAccounts().map((a) => {
    let effectiveStatus = a.status;
    if (a.status === "cooldown" && a.cooldownUntil && Date.parse(a.cooldownUntil) <= nowMs) {
      effectiveStatus = "idle";
    }
    const nodeStates = withUpdatedLocalNodeState(a.nodeStates, { ...a, status: effectiveStatus }, a.updatedAt);

    // Compute cluster-wide effective status & readyNodes across local + reachable peer nodes
    const readyNodes = [];
    const busyNodes = [];
    const cooldownNodes = [];
    for (const [nodeName, ns] of Object.entries(nodeStates)) {
      const isSelf = nodeName === localNode;
      if (!isSelf && onlinePeerNodes && !onlinePeerNodes.has(nodeName)) continue;
      let nStatus = ns?.status || "needs_auth";
      if (nStatus === "cooldown" && ns?.cooldownUntil && Date.parse(ns.cooldownUntil) <= nowMs) {
        nStatus = "idle";
      }
      if (nStatus === "idle") readyNodes.push(nodeName);
      else if (nStatus === "busy") busyNodes.push(nodeName);
      else if (nStatus === "cooldown") cooldownNodes.push(nodeName);
    }
    const clusterStatus =
      effectiveStatus === "busy"
        ? "busy"
        : effectiveStatus === "idle"
          ? "idle"
          : readyNodes.length > 0
            ? "idle"
            : busyNodes.length > 0
              ? "busy"
              : effectiveStatus === "cooldown" || cooldownNodes.length > 0
                ? "cooldown"
                : effectiveStatus;

    let u = a.usage || null;
    if (!u) {
      for (const [nodeName, ns] of Object.entries(nodeStates)) {
        if (nodeName !== localNode && onlinePeerNodes && !onlinePeerNodes.has(nodeName)) continue;
        if (typeof ns?.currentUsedPct === "number" || typeof ns?.weeklyUsedPct === "number") {
          u = {
            plan: ns.plan || null,
            currentUsedPct: ns.currentUsedPct,
            weeklyUsedPct: ns.weeklyUsedPct,
            checkedAt: ns.updatedAt || null,
          };
          break;
        }
      }
    }
    const isWorking = clusterStatus === "busy" || activeWorkerIds.has(a.id);
    const isCoordinating =
      activeCtrlIds.has(a.id) || (a.email && activeCtrlEmails.has(String(a.email).trim().toLowerCase()));
    const liveRole = isWorking ? "working" : isCoordinating ? "controller" : "pool";
    return {
      id: a.id,
      email: a.email,
      profileName: a.profileName,
      provider: a.provider || "gemini_web",
      supportsMcp: !isChatOnlyAccount(a),
      startUrl: a.startUrl || "",
      role: a.role || "pool",
      liveRole,
      hostNode: a.hostNode,
      headless: a.headless,
      status: clusterStatus,
      localStatus: effectiveStatus,
      readyNodes,
      cooldownUntil: clusterStatus === "cooldown" ? a.cooldownUntil : null,
      cooldownRemainingMin: clusterStatus === "cooldown" ? minsUntil(a.cooldownUntil, nowMs) : null,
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
            creditsLimit: u.creditsLimit ?? null,
            creditsUsed: u.creditsUsed ?? null,
            creditsAvailable: u.creditsAvailable ?? null,
            availableModels: Array.isArray(u.availableModels) ? u.availableModels : [],
            currentModel: u.currentModel || null,
            checkedAt: u.checkedAt,
          }
        : null,
      lastUsedAt: a.lastUsedAt,
      lastError: a.lastError,
      profileExists: fs.existsSync(a.profileDir),
      nodeStates,
    };
  });

  const safeLimit = Math.max(1, Math.min(Number(limitTasks) || 15, 50));
  const tasks = db.prepare("SELECT * FROM tasks ORDER BY updated_at DESC LIMIT ?").all(safeLimit).map((r) => {
    const t = rowToTask(r);
    return {
      taskId: t.taskId,
      threadId: t.threadId,
      title: t.title,
      status: t.status,
      assignedAccountId: t.assignedAccountId,
      controllerAccountId: t.controllerAccountId || null,
      controllerEmail: t.controllerEmail || null,
      nomsodSessionId: t.nomsodSessionId || "",
      resultSource: t.resultSource,
      resultSummary: (t.resultSummary || "").slice(0, 800),
      error: t.error || null,
      tabUrl: t.tabUrl || null,
      hasSummary: Boolean(t.resultSummary),
      updatedAt: t.updatedAt,
    };
  });

  return {
    hostNode: getLocalNodeName(),
    stateFile: getDbPath(),
    accounts,
    recentTasks: tasks,
    threads: listThreadsCompact(50),
    health: getWorkerHealthReport(),
  };
}

const IMAGE_ARTIFACT_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const NOMSOD_PREVIEW_URL_RE = /https:\/\/mcp\.nomsod\.net\/(?:m|media)\/[A-Za-z0-9_-]{4,128}/g;
const MIN_ARTIFACT_BYTES = 256;
const MAX_ARTIFACT_BYTES = 20 * 1024 * 1024;

function detectImageExtFromBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return ".png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return ".jpg";
  if (
    buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61
  ) return ".gif";
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) return ".webp";
  return null;
}

export function buildSharedWorkerPrompt({
  taskId,
  prompt,
  handoffContext = "",
  nomsodSessionId = null,
  mode = "work",
  targetNode = getLocalNodeName(),
}) {
  if (mode === "chat") {
    return handoffContext ? `${handoffContext}\n\n${prompt}` : prompt;
  }
  const sessionHint = nomsodSessionId ? `\n- Linked Nomsod sessionId: ${nomsodSessionId}` : "";
  const deviceHint = targetNode ? ` (target device: "${targetNode}")` : "";
  const parts = [
    `[NOMSOD_WORKER_TASK:${taskId}]`,
    "You are running as a background Gemini Web Worker dispatched by Nomsod.",
    "Rules:",
    "- Do NOT call worker_task_dispatch (no nested worker spawning).",
    "- Execute the task directly using Nomsod MCP tools as needed.",
    "- If the user asks for screenshots or images: (a) include any local saved image path(s) in artifactPaths AND keep any bare temporary https://mcp.nomsod.net/m/... previewUrl in resultSummary so the dashboard always ingests and renders them inline; (b) to also display screenshots/images inline inside this Gemini Web chat, download the previewUrl into your sandbox output folder and call show_file (include its returned [file-tag: ...] in your final reply); (c) for newly generated images, display them directly in this chat (do NOT upload to Google Drive).",
    `- When finished (or blocked), report your full, complete result by calling upstream MCP "gemini-workers" tool "worker_task_report"${deviceHint} with { taskId: "${taskId}", status: "done" | "blocked", resultSummary: "...", artifactPaths: [...] }.${sessionHint}`,
  ];
  if (handoffContext) {
    parts.push("", handoffContext);
  }
  parts.push("", "Task:", prompt);
  return parts.join("\n");
}

export async function ingestTaskImages(
  taskId,
  resultSummary,
  artifactPaths = [],
  { maxImages = 4, onWarn = null } = {}
) {
  const baseSummary = String(resultSummary || "").trim();
  const warnings = [];
  const warn = (msg) => {
    warnings.push(msg);
    if (typeof onWarn === "function") {
      try { onWarn(msg); } catch {}
    }
  };
  if (baseSummary.includes("/api/uploads/")) {
    return { summary: baseSummary, ingested: [], warnings };
  }

  const safeTaskId = String(taskId || "task").replace(/[^A-Za-z0-9_-]/g, "") || "task";
  const uploadsDir = getUploadsDir();
  const embeddedImgLines = [];
  const ingested = [];
  let imgIdx = 0;

  // 1. Prefer verified local image files reported via artifactPaths.
  if (Array.isArray(artifactPaths)) {
    const seenPaths = new Set();
    for (const rawPath of artifactPaths) {
      if (imgIdx >= maxImages) break;
      const p = String(rawPath || "").trim();
      if (!p || seenPaths.has(p)) continue;
      seenPaths.add(p);
      const ext = path.extname(p).toLowerCase();
      if (!IMAGE_ARTIFACT_EXTS.has(ext)) continue;
      try {
        if (!fs.existsSync(p)) {
          warn(`Skipped missing image artifact (may reside on another node): ${p}`);
          continue;
        }
        const st = fs.statSync(p);
        if (!st.isFile() || st.size < MIN_ARTIFACT_BYTES || st.size > MAX_ARTIFACT_BYTES) {
          warn(`Skipped image artifact outside size bounds (${st.size} bytes): ${p}`);
          continue;
        }
        const buf = fs.readFileSync(p);
        const detectedExt = detectImageExtFromBuffer(buf);
        if (!detectedExt) {
          warn(`Skipped invalid image artifact signature: ${p}`);
          continue;
        }
        const storedName = `art_${safeTaskId}_${imgIdx}${detectedExt}`;
        fs.writeFileSync(path.join(uploadsDir, storedName), buf);
        const label = path.basename(p).replace(/[\[\]()\r\n]/g, " ").trim() || `image-${imgIdx + 1}`;
        const url = `/api/uploads/${storedName}`;
        embeddedImgLines.push(`![${label}](${url})`);
        ingested.push({ source: "artifactPath", ref: p, storedName, url, bytes: buf.length });
        imgIdx += 1;
      } catch (err) {
        warn(`Failed to ingest image artifact ${p}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // 2. Fallback: fetch temporary Nomsod preview links (strictly pinned origin, no redirects).
  if (imgIdx === 0 && baseSummary) {
    const previewUrls = [...new Set(baseSummary.match(NOMSOD_PREVIEW_URL_RE) || [])];
    for (const previewUrl of previewUrls) {
      if (imgIdx >= maxImages) break;
      try {
        const res = await fetch(previewUrl, {
          redirect: "manual",
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) {
          warn(`Failed to fetch preview image (${res.status}): ${previewUrl}`);
          continue;
        }
        const ab = await res.arrayBuffer();
        const buf = Buffer.from(ab);
        if (buf.length < MIN_ARTIFACT_BYTES || buf.length > MAX_ARTIFACT_BYTES) {
          warn(`Skipped preview image outside size bounds (${buf.length} bytes): ${previewUrl}`);
          continue;
        }
        const detectedExt = detectImageExtFromBuffer(buf);
        if (!detectedExt) {
          warn(`Skipped preview URL with non-image payload: ${previewUrl}`);
          continue;
        }
        const storedName = `art_${safeTaskId}_${imgIdx}${detectedExt}`;
        fs.writeFileSync(path.join(uploadsDir, storedName), buf);
        const label = `screenshot-${imgIdx + 1}${detectedExt}`;
        const url = `/api/uploads/${storedName}`;
        embeddedImgLines.push(`![${label}](${url})`);
        ingested.push({ source: "previewUrl", ref: previewUrl, storedName, url, bytes: buf.length });
        imgIdx += 1;
      } catch (err) {
        warn(`Error fetching preview image ${previewUrl}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  const summary = embeddedImgLines.length
    ? [embeddedImgLines.join("\n\n"), baseSummary].filter(Boolean).join("\n\n")
    : baseSummary;
  return { summary, ingested, warnings };
}

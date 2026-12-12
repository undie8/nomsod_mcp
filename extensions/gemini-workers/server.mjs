#!/usr/bin/env node
/**
 * Nomsod Gemini Web Worker Pool MCP (Standalone Opt-In Extension).
 *
 * Isolated stdio MCP server under `extensions/gemini-workers/` that lets any
 * Gemini chat dispatch async tasks to other pinned Gemini Web Google accounts
 * via detached Chrome CDP runners, collecting compact results via direct MCP
 * callback (`worker_task_report`) with DOM extraction as fallback.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { checkGeminiUsage, launchProfileBrowser } from "./cdp-driver.mjs";
import {
  createTask,
  getPoolBoard,
  getTaskCompact,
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
const DASHBOARD_PATH = path.join(__dirname, "dashboard.mjs");
const DEFAULT_DASHBOARD_PORT = Number(process.env.NOMSOD_WORKERS_DASHBOARD_PORT) || 8771;

const SERVER_INFO = {
  name: "nomsod-gemini-workers",
  version: "0.2.0",
};

const PROTOCOL_VERSION = "2024-11-05";
const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
};

const TOOLS = [
  {
    name: "worker_pool_status",
    description:
      "Show the compact rolling pin-board of all registered Gemini Web worker accounts (status, hostNode, cooldown) and recent dispatched tasks.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        limitTasks: {
          type: "integer",
          description: "Maximum recent tasks to list (1-50, default 10).",
        },
      },
    },
  },
  {
    name: "worker_account_upsert",
    description:
      "Register or update a pinned Gemini Web worker account (e.g. gunctm@gmail.com) with its persistent Chrome profile name, headless preference, and status.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: 'Short account identifier (e.g. "gunctm").' },
        email: { type: "string", description: 'Google account email (e.g. "gunctm@gmail.com").' },
        profileName: { type: "string", description: 'Persistent Chrome profile folder name (defaults to "gw-<id>").' },
        role: {
          type: "string",
          enum: ["worker", "controller", "both"],
          description: 'Account role: "worker" (background worker), "controller" (main chat only; never auto-picked for worker jobs), or "both".',
        },
        headless: { type: "boolean", description: "Run Chrome headless for background tasks (default true)." },
        status: { type: "string", enum: ["idle", "needs_auth", "cooldown"], description: "Account status." },
        cooldownMinutes: { type: "number", description: "Optional cooldown minutes (0 clears cooldown)." },
        note: { type: "string", description: "Optional note." },
      },
      required: ["id"],
    },
  },
  {
    name: "worker_account_takeover",
    description:
      "Open a visible headed Chrome window for a worker account's persistent profile at gemini.google.com so the user can sign in once, solve CAPTCHA, and verify Nomsod MCP access. Close Chrome when finished, then mark the account idle.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        accountId: { type: "string", description: 'Registered worker account id (e.g. "gunctm").' },
        url: { type: "string", description: "Optional URL to open (default: https://gemini.google.com/app)." },
      },
      required: ["accountId"],
    },
  },
  {
    name: "worker_task_dispatch",
    description:
      "Dispatch an asynchronous task to an idle Gemini Web worker account (or a specific accountId). Spawns a detached background runner and returns taskId immediately.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Clear, self-contained task instruction for the worker Gemini account." },
        title: { type: "string", description: "Short task title for the rolling board." },
        accountId: { type: "string", description: "Optional specific worker account id (omit for LRU idle pick)." },
        controllerAccountId: { type: "string", description: "Optional accountId of the main controller chat that dispatched this task." },
        controllerEmail: { type: "string", description: "Optional Google email of the main controller chat (for tracking origin even if unregistered)." },
        controllerChatUrl: { type: "string", description: "Optional Gemini Web chat URL of the main controller chat (required for future CDP auto-wake)." },
        wakeOnComplete: { type: "boolean", description: "Whether to attempt waking the controller chat upon completion (only possible when controllerAccountId is registered and controllerChatUrl is provided)." },
        nomsodSessionId: { type: "string", description: "Optional Nomsod MCP session ID to link with this task." },
        headless: { type: "boolean", description: "Override headless mode for this run." },
        mentionNomsod: { type: "boolean", description: "Prefix the dispatched prompt with @Nomsod Mcp (default true)." },
        timeoutSec: { type: "integer", description: "Max wait seconds for the worker run (30-900, default 300)." },
      },
      required: ["prompt"],
    },
  },
  {
    name: "worker_task_get",
    description:
      "Read compact status, resultSummary, and artifactPaths for a dispatched task from any chat/account. Pass afterEventId to fetch only incremental log events.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task ID returned by worker_task_dispatch." },
        afterEventId: { type: "integer", description: "Optional delta cursor: return only events with eventId > afterEventId." },
        includeEvents: { type: "boolean", description: "Include event log array (default false)." },
      },
      required: ["taskId"],
    },
  },
  {
    name: "worker_task_report",
    description:
      "Called by a Gemini Web Worker account upon completing (or getting blocked on) a dispatched task to submit a concise resultSummary and artifactPaths directly back to the pool.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task ID from the [NOMSOD_WORKER_TASK:<taskId>] header." },
        status: { type: "string", enum: ["done", "blocked", "failed"], description: "Final status of the worker run." },
        resultSummary: { type: "string", description: "Concise result summary (keep under 4,000 chars)." },
        artifactPaths: { type: "array", items: { type: "string" }, description: "Optional list of file paths created/updated." },
        nomsodSessionId: { type: "string", description: "Optional Nomsod MCP session ID updated by the worker." },
      },
      required: ["taskId", "status", "resultSummary"],
    },
  },
  {
    name: "worker_task_cancel",
    description:
      "Cancel a running worker task, terminate its detached runner/Chrome instance, and release the worker account back to idle.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task ID to cancel." },
      },
      required: ["taskId"],
    },
  },
  {
    name: "worker_task_wait",
    description:
      "Long-poll until one or more dispatched tasks complete (mode=\"any\" or \"all\"), up to waitSec (default 45s, max 90s) to stay safely under MCP timeouts. Automatically reconciles dead runners.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Single taskId to wait for." },
        taskIds: { type: "array", items: { type: "string" }, description: "List of taskIds to wait for." },
        mode: { type: "string", enum: ["any", "all"], description: "Return when any or all tasks reach a terminal state (default \"all\")." },
        waitSec: { type: "integer", description: "Max seconds to wait in this call (5-90, default 45)." },
      },
    },
  },
  {
    name: "worker_quota_check",
    description:
      "Check live Gemini Web usage limits (https://gemini.google.com/usage) for one accountId (or all non-busy accounts), capturing currentUsedPct, weeklyUsedPct, and exact reset countdown timers.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        accountId: {
          type: "string",
          description: "Optional specific accountId to check (omit to check all non-busy registered accounts).",
        },
        headless: {
          type: "boolean",
          description: "Override headless mode (default true).",
        },
      },
    },
  },
  {
    name: "worker_dashboard_start",
    description:
      "Start (or verify) the local Gemini Worker Pool Mini Web Dashboard (default http://127.0.0.1:8771) showing live quota bars, ticking reset countdowns, quick dispatch, and recent tasks.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        port: {
          type: "integer",
          description: "Optional localhost port (default 8771).",
        },
      },
    },
  },
];

function buildWorkerPrompt({ taskId, prompt, nomsodSessionId }) {
  const sessionHint = nomsodSessionId ? `\n- Linked Nomsod sessionId: ${nomsodSessionId}` : "";
  return [
    `[NOMSOD_WORKER_TASK:${taskId}]`,
    "You are running as a background Gemini Web Worker dispatched by Nomsod.",
    "Rules:",
    "- Do NOT call worker_task_dispatch (no nested worker spawning).",
    "- Execute the task directly using Nomsod MCP tools as needed.",
    "- Keep large outputs/code in files and report only a concise summary + artifactPaths.",
    `- When finished (or blocked), report your result by calling upstream MCP "gemini-workers" tool "worker_task_report" with { taskId: "${taskId}", status: "done" | "blocked", resultSummary: "...", artifactPaths: [...] }.${sessionHint}`,
    "",
    "Task:",
    prompt,
  ].join("\n");
}

function jsonText(obj) {
  return { content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] };
}

function errText(msg) {
  return { isError: true, content: [{ type: "text", text: String(msg) }] };
}

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "worker_pool_status": {
      reconcileStaleTasks();
      return jsonText(getPoolBoard(args.limitTasks));
    }

    case "worker_account_upsert": {
      if (!args.id || typeof args.id !== "string") return errText("Missing required parameter: id");
      const record = upsertAccount({
        id: args.id,
        email: args.email,
        profileName: args.profileName,
        role: args.role,
        headless: args.headless,
        status: args.status,
        cooldownMinutes: args.cooldownMinutes,
        note: args.note,
      });
      return jsonText({ ok: true, account: record });
    }

    case "worker_account_takeover": {
      const accountId = sanitizeId(args.accountId);
      const state = loadState();
      const acc = state.accounts[accountId];
      if (!acc) return errText(`Worker account "${args.accountId}" not found.`);
      const launched = await launchProfileBrowser({
        profileDir: acc.profileDir,
        headless: false,
        url: typeof args.url === "string" && args.url.trim() ? args.url.trim() : "https://gemini.google.com/app",
        detach: true,
      });
      return jsonText({
        ok: true,
        accountId: acc.id,
        email: acc.email,
        profileName: acc.profileName,
        profileDir: acc.profileDir,
        pid: launched.pid,
        nextStep: `Sign in as ${acc.email || acc.id} in the opened Chrome window, confirm Nomsod MCP works, close Chrome, then set status="idle".`,
      });
    }

    case "worker_task_dispatch": {
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      if (!prompt) return errText("Missing required parameter: prompt");

      const account = pickAvailableAccount(args.accountId);
      const useHeadless = typeof args.headless === "boolean" ? args.headless : account.headless;
      const task = createTask({
        title: args.title,
        prompt,
        accountId: account.id,
        controllerAccountId: args.controllerAccountId,
        controllerEmail: args.controllerEmail,
        controllerChatUrl: args.controllerChatUrl,
        wakeOnComplete: Boolean(args.wakeOnComplete),
        nomsodSessionId: args.nomsodSessionId,
        headless: useHeadless,
        timeoutSec: args.timeoutSec,
      });

      const fullPrompt = buildWorkerPrompt({
        taskId: task.taskId,
        prompt,
        nomsodSessionId: task.nomsodSessionId,
        mentionNomsod: args.mentionNomsod,
      });

      updateTask(task.taskId, { dispatchedPrompt: fullPrompt });

      const child = spawn(process.execPath, [RUNNER_PATH, task.taskId], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();

      updateTask(task.taskId, { runnerPid: child.pid || null });

      const controllerNote = task.wakeOnComplete && !task.canAutoWakeController
        ? "Auto-wake unavailable: controllerAccountId is not registered in the pool (with role='controller' or 'both') or controllerChatUrl is missing. Use worker_task_wait or Telegram notifications instead."
        : null;

      return jsonText({
        ok: true,
        dispatched: true,
        taskId: task.taskId,
        runnerPid: child.pid || null,
        assignedAccountId: account.id,
        email: account.email,
        controllerAccountId: task.controllerAccountId,
        controllerEmail: task.controllerEmail,
        canAutoWakeController: task.canAutoWakeController,
        controllerNote,
        headless: task.headless,
        nextStep: `Poll worker_task_wait(taskId="${task.taskId}") or worker_task_get(taskId="${task.taskId}") from any chat/account.`,
      });
    }

    case "worker_task_get": {
      if (!args.taskId || typeof args.taskId !== "string") return errText("Missing required parameter: taskId");
      reconcileStaleTasks();
      const task = getTaskCompact(args.taskId.trim(), {
        afterEventId: typeof args.afterEventId === "number" ? args.afterEventId : undefined,
        includeEvents: Boolean(args.includeEvents),
      });
      if (!task) return errText(`Task not found: ${args.taskId}`);
      return jsonText(task);
    }

    case "worker_task_wait": {
      const ids = [];
      if (typeof args.taskId === "string" && args.taskId.trim()) ids.push(args.taskId.trim());
      if (Array.isArray(args.taskIds)) {
        for (const x of args.taskIds) {
          if (typeof x === "string" && x.trim() && !ids.includes(x.trim())) ids.push(x.trim());
        }
      }
      if (!ids.length) return errText("Provide taskId or taskIds.");

      const mode = args.mode === "any" ? "any" : "all";
      const waitSec = Math.max(5, Math.min(Number(args.waitSec) || 45, 90));
      const deadline = Date.now() + waitSec * 1000;
      const isTerminal = (t) => !t || ["done", "blocked", "failed", "cancelled"].includes(t.status);

      while (true) {
        reconcileStaleTasks();
        const tasks = ids.map((id) => getTaskCompact(id)).filter(Boolean);
        const doneCount = tasks.filter(isTerminal).length;
        const satisfied = mode === "any" ? doneCount > 0 : doneCount === ids.length;
        if (satisfied || Date.now() >= deadline) {
          return jsonText({
            ok: true,
            completed: satisfied,
            mode,
            tasks,
          });
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
    }

    case "worker_task_report": {
      const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
      if (!taskId) return errText("Missing required parameter: taskId");
      const status = ["done", "blocked", "failed"].includes(args.status) ? args.status : "done";
      const resultSummary = typeof args.resultSummary === "string" ? args.resultSummary.trim() : "";
      const artifactPaths = Array.isArray(args.artifactPaths)
        ? args.artifactPaths.map((p) => String(p).trim()).filter(Boolean)
        : [];

      const updated = updateTask(
        taskId,
        {
          status,
          resultSummary,
          resultSource: "mcp_report",
          artifactPaths,
          nomsodSessionId: args.nomsodSessionId || undefined,
          completedAt: new Date().toISOString(),
        },
        `Worker submitted report (${status})`
      );
      if (!updated) return errText(`Task not found: ${taskId}`);
      if (updated.assignedAccountId) {
        setAccountState(updated.assignedAccountId, { status: "idle", lastError: null });
      }
      return jsonText({ ok: true, taskId, status: updated.status, recorded: true });
    }

    case "worker_task_cancel": {
      const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
      if (!taskId) return errText("Missing required parameter: taskId");
      const raw = loadState().tasks[taskId];
      if (!raw) return errText(`Task not found: ${taskId}`);
      if (raw.runnerPid) {
        try {
          process.kill(raw.runnerPid, "SIGTERM");
        } catch {
          // ignore
        }
      }
      const updated = updateTask(
        taskId,
        { status: "cancelled", error: "Cancelled by user", completedAt: new Date().toISOString() },
        "Cancellation requested"
      );
      if (updated?.assignedAccountId) {
        setAccountState(updated.assignedAccountId, { status: "idle" });
      }
      return jsonText({ ok: true, taskId, status: "cancelled" });
    }

    case "worker_quota_check": {
      const state = loadState();
      const targets = args.accountId
        ? [state.accounts[sanitizeId(args.accountId)]].filter(Boolean)
        : Object.values(state.accounts).filter((a) => a.status !== "busy");

      if (!targets.length) {
        return errText(args.accountId ? `Worker account "${args.accountId}" not found.` : "No non-busy worker accounts to check.");
      }

      const results = [];
      for (const acc of targets) {
        try {
          const useHeadless = typeof args.headless === "boolean" ? args.headless : acc.headless;
          const res = await checkGeminiUsage({ profileDir: acc.profileDir, headless: useHeadless });
          if (res.needsAuth) {
            setAccountState(acc.id, { status: "needs_auth", lastError: res.error });
            results.push({ accountId: acc.id, email: acc.email, ok: false, needsAuth: true, error: res.error });
          } else if (res.ok && res.usage) {
            const updatedAcc = recordAccountUsage(acc.id, res.usage);
            results.push({
              accountId: acc.id,
              email: acc.email,
              ok: true,
              status: updatedAcc?.status || acc.status,
              cooldownUntil: updatedAcc?.cooldownUntil || null,
              usage: res.usage,
            });
          } else {
            results.push({
              accountId: acc.id,
              email: acc.email,
              ok: false,
              error: "Could not parse usage percentages from page",
              rawSnippet: res.rawSnippet || "",
            });
          }
        } catch (err) {
          results.push({
            accountId: acc.id,
            email: acc.email,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return jsonText({ ok: true, checked: results.length, results });
    }

    case "worker_dashboard_start": {
      const port = Number.isInteger(Number(args.port)) && Number(args.port) >= 1024 && Number(args.port) <= 65535
        ? Number(args.port)
        : DEFAULT_DASHBOARD_PORT;
      const url = `http://127.0.0.1:${port}`;
      const isAlive = async () => {
        try {
          const ac = new AbortController();
          const t = setTimeout(() => ac.abort(), 1200);
          const res = await fetch(`${url}/api/board`, { signal: ac.signal });
          clearTimeout(t);
          return res.ok;
        } catch {
          return false;
        }
      };

      if (await isAlive()) {
        return jsonText({ ok: true, url, started: false, alreadyRunning: true });
      }

      const child = spawn(process.execPath, [DASHBOARD_PATH], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: { ...process.env, NOMSOD_WORKERS_DASHBOARD_PORT: String(port) },
      });
      child.unref();

      let ready = false;
      for (let i = 0; i < 12; i++) {
        await new Promise((r) => setTimeout(r, 250));
        if (await isAlive()) {
          ready = true;
          break;
        }
      }
      return jsonText({
        ok: ready,
        url,
        started: true,
        alreadyRunning: false,
        pid: child.pid || null,
        error: ready ? null : "Dashboard process spawned but did not respond within 3s.",
      });
    }

    default:
      return errText(`Unknown tool: ${name}`);
  }
}

if (process.argv.includes("--status")) {
  console.log(JSON.stringify(getPoolBoard(10), null, 2));
  process.exit(0);
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  const { id, method, params } = req;
  if (method === "notifications/initialized" || id === undefined) return;

  try {
    if (method === "initialize") {
      send({
        jsonrpc: "2.0",
        id,
        result: { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO },
      });
      return;
    }
    if (method === "ping") {
      send({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      return;
    }
    if (method === "tools/call") {
      const result = await handleToolCall(params?.name, params?.arguments);
      send({ jsonrpc: "2.0", id, result });
      return;
    }
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (err) {
    send({
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
    });
  }
});

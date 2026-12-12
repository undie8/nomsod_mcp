#!/usr/bin/env node
/**
 * Nomsod Gemini Web Worker Pool MCP (Standalone Opt-In Extension).
 *
 * Isolated stdio MCP server under `extensions/gemini-workers/` that lets any
 * Gemini chat dispatch async tasks to other pinned Gemini Web Google accounts
 * via Chrome CDP, collecting compact results via direct MCP callback
 * (`worker_task_report`) with DOM extraction as fallback.
 */
import readline from "node:readline";
import { launchProfileBrowser, runGeminiWebWorker } from "./cdp-driver.mjs";
import {
  addTaskEvent,
  createTask,
  getPoolBoard,
  getTaskCompact,
  loadState,
  pickAvailableAccount,
  sanitizeId,
  setAccountState,
  updateTask,
  upsertAccount,
} from "./store.mjs";

const SERVER_INFO = {
  name: "nomsod-gemini-workers",
  version: "0.1.0",
};

const PROTOCOL_VERSION = "2024-11-05";
const DEFAULT_COOLDOWN_MINUTES = 180;
const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
};

/** @type {Map<string, AbortController>} */
const activeRuns = new Map();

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
        id: {
          type: "string",
          description: "Short account identifier (e.g. \"gunctm\").",
        },
        email: {
          type: "string",
          description: "Google account email (e.g. \"gunctm@gmail.com\").",
        },
        profileName: {
          type: "string",
          description: "Persistent Chrome profile folder name (defaults to \"gw-<id>\").",
        },
        headless: {
          type: "boolean",
          description: "Run Chrome headless for background tasks (default true; set false if Google challenges headless).",
        },
        status: {
          type: "string",
          enum: ["idle", "needs_auth", "cooldown"],
          description: "Account status (set to \"idle\" after completing manual sign-in via worker_account_takeover).",
        },
        cooldownMinutes: {
          type: "number",
          description: "Optional cooldown minutes (0 clears cooldown).",
        },
        note: {
          type: "string",
          description: "Optional note (e.g. tier/plan).",
        },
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
        accountId: {
          type: "string",
          description: "Registered worker account id (e.g. \"gunctm\").",
        },
        url: {
          type: "string",
          description: "Optional URL to open (default: https://gemini.google.com/app).",
        },
      },
      required: ["accountId"],
    },
  },
  {
    name: "worker_task_dispatch",
    description:
      "Dispatch an asynchronous task to an idle Gemini Web worker account (or a specific accountId). Returns taskId immediately while Chrome runs in the background.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "Clear, self-contained task instruction for the worker Gemini account.",
        },
        title: {
          type: "string",
          description: "Short task title for the rolling board.",
        },
        accountId: {
          type: "string",
          description: "Optional specific worker account id (omit to auto-pick least-recently-used idle account).",
        },
        nomsodSessionId: {
          type: "string",
          description: "Optional Nomsod MCP session ID to link with this task.",
        },
        headless: {
          type: "boolean",
          description: "Override headless mode for this run (defaults to the account's setting).",
        },
        mentionNomsod: {
          type: "boolean",
          description: "Prefix the dispatched prompt with @Nomsod Mcp (default true).",
        },
        timeoutSec: {
          type: "integer",
          description: "Max wait seconds for the worker run (30-900, default 300).",
        },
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
        taskId: {
          type: "string",
          description: "Task ID returned by worker_task_dispatch.",
        },
        afterEventId: {
          type: "integer",
          description: "Optional delta cursor: return only events with eventId > afterEventId.",
        },
        includeEvents: {
          type: "boolean",
          description: "Include event log array (default false to prevent context bloat).",
        },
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
        taskId: {
          type: "string",
          description: "Task ID from the [NOMSOD_WORKER_TASK:<taskId>] header.",
        },
        status: {
          type: "string",
          enum: ["done", "blocked", "failed"],
          description: "Final status of the worker run.",
        },
        resultSummary: {
          type: "string",
          description: "Concise result summary (keep under 4,000 chars; save large outputs to files and list them in artifactPaths).",
        },
        artifactPaths: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of file paths created or updated by the worker.",
        },
        nomsodSessionId: {
          type: "string",
          description: "Optional Nomsod MCP session ID updated by the worker.",
        },
      },
      required: ["taskId", "status", "resultSummary"],
    },
  },
  {
    name: "worker_task_cancel",
    description:
      "Cancel a running worker task, close its Chrome instance, and release the worker account back to idle.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        taskId: {
          type: "string",
          description: "Task ID to cancel.",
        },
      },
      required: ["taskId"],
    },
  },
];

function buildWorkerPrompt({ taskId, prompt, nomsodSessionId, mentionNomsod }) {
  const prefix = mentionNomsod !== false ? "@Nomsod Mcp " : "";
  const sessionHint = nomsodSessionId
    ? `\n- Linked Nomsod sessionId: ${nomsodSessionId}`
    : "";

  return [
    `${prefix}[NOMSOD_WORKER_TASK:${taskId}]`,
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

function startBackgroundRun(task, account, fullPrompt) {
  const ac = new AbortController();
  activeRuns.set(task.taskId, ac);

  const isExternallyCompleted = () => {
    const latest = getTaskCompact(task.taskId);
    return Boolean(
      latest &&
        latest.resultSource === "mcp_report" &&
        (latest.status === "done" || latest.status === "blocked" || latest.status === "failed")
    );
  };

  runGeminiWebWorker({
    profileDir: account.profileDir,
    prompt: fullPrompt,
    headless: task.headless,
    timeoutSec: task.timeoutSec,
    signal: ac.signal,
    isExternallyCompleted,
    onEvent: (type, msg) => addTaskEvent(task.taskId, type, msg),
  })
    .then((res) => {
      const now = new Date().toISOString();
      if (res.outcome === "reported" || isExternallyCompleted()) {
        updateTask(task.taskId, { tabUrl: res.tabUrl || null });
        setAccountState(account.id, { status: "idle", lastError: null });
        return;
      }

      if (res.outcome === "dom_done") {
        updateTask(
          task.taskId,
          {
            status: "done",
            resultSummary: res.answer || "",
            resultSource: "dom_fallback",
            tabUrl: res.tabUrl || null,
            completedAt: now,
          },
          "Completed via DOM fallback extraction"
        );
        setAccountState(account.id, { status: "idle", lastError: null });
        return;
      }

      if (res.outcome === "quota_limited") {
        const until = new Date(Date.now() + DEFAULT_COOLDOWN_MINUTES * 60_000).toISOString();
        setAccountState(account.id, {
          status: "cooldown",
          cooldownUntil: until,
          lastError: res.error || "Quota limit detected",
        });
        updateTask(
          task.taskId,
          {
            status: "failed",
            error: res.error || "Quota limit detected",
            tabUrl: res.tabUrl || null,
            completedAt: now,
          },
          `Account "${account.id}" hit quota limit; cooled down until ${until}`
        );
        return;
      }

      if (res.outcome === "needs_auth") {
        setAccountState(account.id, {
          status: "needs_auth",
          lastError: res.error || "Sign-in required",
        });
        updateTask(
          task.taskId,
          {
            status: "blocked",
            error: res.error || "Sign-in required",
            tabUrl: res.tabUrl || null,
            completedAt: now,
          },
          `Account "${account.id}" requires manual sign-in (worker_account_takeover)`
        );
        return;
      }

      if (res.outcome === "cancelled") {
        setAccountState(account.id, { status: "idle" });
        updateTask(
          task.taskId,
          {
            status: "cancelled",
            error: res.error || "Cancelled",
            tabUrl: res.tabUrl || null,
            completedAt: now,
          },
          "Task cancelled"
        );
        return;
      }

      // timeout or failed
      setAccountState(account.id, { status: "idle", lastError: res.error || res.outcome });
      updateTask(
        task.taskId,
        {
          status: "failed",
          error: res.error || `Worker ended with outcome: ${res.outcome}`,
          tabUrl: res.tabUrl || null,
          completedAt: now,
        },
        res.error || `Worker failed (${res.outcome})`
      );
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      setAccountState(account.id, { status: "idle", lastError: msg });
      updateTask(
        task.taskId,
        {
          status: "failed",
          error: msg,
          completedAt: new Date().toISOString(),
        },
        `Worker runtime error: ${msg}`
      );
    })
    .finally(() => {
      activeRuns.delete(task.taskId);
    });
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
      return jsonText(getPoolBoard(args.limitTasks));
    }

    case "worker_account_upsert": {
      if (!args.id || typeof args.id !== "string") {
        return errText("Missing required parameter: id");
      }
      const record = upsertAccount({
        id: args.id,
        email: args.email,
        profileName: args.profileName,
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
      if (!acc) {
        return errText(`Worker account "${args.accountId}" not found. Register it first via worker_account_upsert.`);
      }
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
        nextStep: `Sign in as ${acc.email || acc.id} in the opened Chrome window, confirm Nomsod MCP works, close Chrome, then set status="idle" via worker_account_upsert(id="${acc.id}", status="idle").`,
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

      startBackgroundRun(task, account, fullPrompt);

      return jsonText({
        ok: true,
        dispatched: true,
        taskId: task.taskId,
        assignedAccountId: account.id,
        email: account.email,
        headless: task.headless,
        nextStep: `Poll worker_task_get(taskId="${task.taskId}") from any chat/account.`,
      });
    }

    case "worker_task_get": {
      if (!args.taskId || typeof args.taskId !== "string") {
        return errText("Missing required parameter: taskId");
      }
      const task = getTaskCompact(args.taskId.trim(), {
        afterEventId: typeof args.afterEventId === "number" ? args.afterEventId : undefined,
        includeEvents: Boolean(args.includeEvents),
      });
      if (!task) return errText(`Task not found: ${args.taskId}`);
      return jsonText(task);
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
      const ac = activeRuns.get(taskId);
      if (ac) ac.abort();
      const updated = updateTask(
        taskId,
        { status: "cancelled", error: "Cancelled by user", completedAt: new Date().toISOString() },
        "Cancellation requested"
      );
      if (!updated) return errText(`Task not found: ${taskId}`);
      if (updated.assignedAccountId) {
        setAccountState(updated.assignedAccountId, { status: "idle" });
      }
      return jsonText({ ok: true, taskId, status: "cancelled" });
    }

    default:
      return errText(`Unknown tool: ${name}`);
  }
}

// Optional CLI helper for quick inspection without MCP framing.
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
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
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
    send({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    send({
      jsonrpc: "2.0",
      id,
      error: {
        code: -32603,
        message: err instanceof Error ? err.message : String(err),
      },
    });
  }
});

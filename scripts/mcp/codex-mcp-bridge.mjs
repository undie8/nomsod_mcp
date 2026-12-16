#!/usr/bin/env node
/**
 * Nomsod Codex CLI MCP Bridge (zero-dependency stdio MCP server).
 *
 * OpenAI removed `codex mcp-server` in Codex CLI 0.154.0. This lightweight
 * stdio JSON-RPC bridge exposes `codex exec`, `codex exec review`,
 * `codex exec resume`, and `codex login status` as standard MCP tools so
 * Nomsod Hub can call Codex CLI on any connected macOS or Windows node.
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const SERVER_INFO = {
  name: "nomsod-codex-mcp",
  version: "1.0.0",
};

const PROTOCOL_VERSION = "2024-11-05";

function resolveWindowsCodexBinary(home) {
  const codexHome = process.env.CODEX_HOME || path.join(home, ".codex");
  const configPath = path.join(codexHome, "config.toml");
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const match = raw.match(/^\s*CODEX_CLI_PATH\s*=\s*(['"])([^'"\r\n]+codex\.exe)\1/im);
    if (match) {
      const candidate = match[1] === '"' ? match[2].replace(/\\\\/g, "\\") : match[2];
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  } catch {
    // ignore missing or unreadable config.toml
  }

  try {
    const installLocation = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "(Get-AppxPackage OpenAI.Codex | Sort-Object { [version]$_.Version } -Descending | Select-Object -First 1 -ExpandProperty InstallLocation)",
      ],
      { encoding: "utf8", timeout: 5000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }
    ).trim();
    if (installLocation) {
      const candidate = path.join(installLocation, "app", "resources", "codex.exe");
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  } catch {
    // ignore Appx lookup failure
  }

  const fallbacks = [
    path.join(home, "AppData", "Roaming", "npm", "codex.cmd"),
    path.join(codexHome, "plugins", ".plugin-appserver", "codex.exe"),
  ];
  for (const candidate of fallbacks) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return "codex";
}

function resolveCodexBinary() {
  if (process.env.CODEX_BIN && fs.existsSync(process.env.CODEX_BIN)) {
    return process.env.CODEX_BIN;
  }
  const home = os.homedir();
  if (process.platform === "win32") {
    return resolveWindowsCodexBinary(home);
  }
  const candidates = [
    path.join(home, ".local", "bin", "codex"),
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return "codex";
}

function runCommand(bin, args, options = {}) {
  const timeoutMs = Math.min(Math.max(Number(options.timeoutMs) || 180000, 5000), 600000);
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const isWinBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
    const quoteCmdArg = (value) => {
      const s = String(value).replace(/"/g, '""');
      return `"${s}"`;
    };
    const child = isWinBatch
      ? spawn(
          process.env.ComSpec || "cmd.exe",
          ["/d", "/s", "/c", `"${[bin, ...args].map(quoteCmdArg).join(" ")}"`],
          {
            cwd: options.cwd || process.cwd(),
            env: process.env,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
            windowsVerbatimArguments: true,
          }
        )
      : spawn(bin, args, {
          cwd: options.cwd || process.cwd(),
          env: process.env,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 3000).unref();
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      if (stdout.length < 512_000) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 256_000) stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ exitCode: -1, stdout, stderr: err.message, timedOut });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? -1, stdout, stderr, timedOut });
    });

    if (typeof options.stdin === "string") {
      child.stdin.write(options.stdin, "utf8");
    }
    child.stdin.end();
  });
}

const TOOLS = [
  {
    name: "codex_status",
    description:
      "Check the local OpenAI Codex CLI installation path, version, and ChatGPT/API login status.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "codex_exec",
    description:
      "Run OpenAI Codex CLI non-interactively (`codex exec`) to analyze code, answer technical questions, or perform repository edits.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "Task or prompt for Codex CLI.",
        },
        cwd: {
          type: "string",
          description: "Working directory for Codex CLI (defaults to current directory).",
        },
        model: {
          type: "string",
          description: "Optional model override (e.g. gpt-5.3-codex or configured default).",
        },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write", "danger-full-access"],
          description: "Sandbox policy for shell commands (default: read-only).",
        },
        addDirs: {
          type: "array",
          items: { type: "string" },
          description: "Additional writable directories alongside cwd.",
        },
        search: {
          type: "boolean",
          description: "Enable live web search inside Codex CLI.",
        },
        skipGitRepoCheck: {
          type: "boolean",
          description: "Allow running outside a Git repository (default: true).",
        },
        timeoutMs: {
          type: "number",
          description: "Execution timeout in milliseconds (default: 180000, max: 600000).",
        },
      },
      required: ["prompt"],
    },
  },
  {
    name: "codex_review",
    description:
      "Run non-interactive Codex CLI code review (`codex exec review`) against uncommitted changes, a base branch, or a specific commit.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Git repository path to review.",
        },
        base: {
          type: "string",
          description: "Review changes against this base branch (e.g. main).",
        },
        uncommitted: {
          type: "boolean",
          description: "Review staged, unstaged, and untracked changes.",
        },
        commit: {
          type: "string",
          description: "Review changes introduced by a specific commit SHA.",
        },
        prompt: {
          type: "string",
          description: "Optional custom review instructions.",
        },
        model: {
          type: "string",
          description: "Optional model override.",
        },
        timeoutMs: {
          type: "number",
          description: "Execution timeout in milliseconds (default: 180000).",
        },
      },
    },
  },
  {
    name: "codex_resume",
    description:
      "Continue a previous Codex CLI session (`codex exec resume`) with a follow-up prompt.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "Follow-up instruction for the resumed Codex session.",
        },
        sessionId: {
          type: "string",
          description: "Specific Codex session ID to resume (omit to use --last).",
        },
        cwd: {
          type: "string",
          description: "Working directory for the session.",
        },
        model: {
          type: "string",
          description: "Optional model override.",
        },
        timeoutMs: {
          type: "number",
          description: "Execution timeout in milliseconds (default: 180000).",
        },
      },
      required: ["prompt"],
    },
  },
];

async function handleToolCall(name, args = {}) {
  const bin = resolveCodexBinary();

  if (name === "codex_status") {
    const [ver, login] = await Promise.all([
      runCommand(bin, ["--version"], { timeoutMs: 15000 }),
      runCommand(bin, ["login", "status"], { timeoutMs: 15000 }),
    ]);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              binaryPath: bin,
              platform: process.platform,
              version: (ver.stdout || ver.stderr).trim(),
              loginStatus: (login.stdout || login.stderr).trim(),
              ok: ver.exitCode === 0,
            },
            null,
            2
          ),
        },
      ],
    };
  }

  if (name === "codex_exec") {
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if (!prompt) {
      return {
        isError: true,
        content: [{ type: "text", text: "Missing required parameter: prompt" }],
      };
    }

    const outFile = path.join(
      os.tmpdir(),
      `nomsod-codex-out-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`
    );
    const cliArgs = ["exec", "--color", "never", "-o", outFile];
    const sandbox = args.sandbox || "read-only";
    cliArgs.push("-s", sandbox);
    if (args.skipGitRepoCheck !== false) cliArgs.push("--skip-git-repo-check");
    if (args.model) cliArgs.push("-m", String(args.model));
    if (args.search) cliArgs.push("--search");
    if (args.cwd) cliArgs.push("-C", String(args.cwd));
    if (Array.isArray(args.addDirs)) {
      for (const dir of args.addDirs) {
        if (typeof dir === "string" && dir.trim()) cliArgs.push("--add-dir", dir.trim());
      }
    }
    cliArgs.push("-");

    try {
      const res = await runCommand(bin, cliArgs, {
        cwd: args.cwd,
        stdin: prompt,
        timeoutMs: args.timeoutMs,
      });

      let finalMessage = "";
      if (fs.existsSync(outFile)) {
        finalMessage = fs.readFileSync(outFile, "utf8").trim();
      }
      const output =
        finalMessage ||
        res.stdout.trim() ||
        res.stderr.trim() ||
        `(Codex exited with code ${res.exitCode})`;

      if (res.timedOut) {
        return {
          isError: true,
          content: [{ type: "text", text: `Codex timed out.\n\nPartial output:\n${output}` }],
        };
      }
      return {
        isError: res.exitCode !== 0 && !finalMessage,
        content: [{ type: "text", text: output }],
      };
    } finally {
      try {
        fs.rmSync(outFile, { force: true });
      } catch {
        // ignore
      }
    }
  }

  if (name === "codex_review") {
    const cliArgs = ["exec", "review", "--color", "never"];
    if (args.base) cliArgs.push("--base", String(args.base));
    if (args.uncommitted) cliArgs.push("--uncommitted");
    if (args.commit) cliArgs.push("--commit", String(args.commit));
    if (args.model) cliArgs.push("-m", String(args.model));
    if (args.prompt) cliArgs.push(String(args.prompt));

    const res = await runCommand(bin, cliArgs, {
      cwd: args.cwd,
      timeoutMs: args.timeoutMs,
    });
    const text = res.stdout.trim() || res.stderr.trim() || `(Codex review exited with code ${res.exitCode})`;
    return {
      isError: res.timedOut || res.exitCode !== 0,
      content: [{ type: "text", text }],
    };
  }

  if (name === "codex_resume") {
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if (!prompt) {
      return {
        isError: true,
        content: [{ type: "text", text: "Missing required parameter: prompt" }],
      };
    }
    const cliArgs = ["exec", "resume"];
    if (args.sessionId) cliArgs.push(String(args.sessionId));
    else cliArgs.push("--last");
    if (args.model) cliArgs.push("-m", String(args.model));
    cliArgs.push("-");

    const res = await runCommand(bin, cliArgs, {
      cwd: args.cwd,
      stdin: prompt,
      timeoutMs: args.timeoutMs,
    });
    const text = res.stdout.trim() || res.stderr.trim() || `(Codex resume exited with code ${res.exitCode})`;
    return {
      isError: res.timedOut || res.exitCode !== 0,
      content: [{ type: "text", text }],
    };
  }

  return {
    isError: true,
    content: [{ type: "text", text: `Unknown tool: ${name}` }],
  };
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

  if (method === "notifications/initialized" || id === undefined) {
    return;
  }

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

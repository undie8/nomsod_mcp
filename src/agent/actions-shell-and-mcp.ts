import { promises as fs, type BigIntStats, type Stats } from "node:fs";
import path from "node:path";
import {
  DEFAULT_MAX_SHELL_OUTPUT_CHARS,
  buildScrubbedShellEnv,
  prepareShellInvocation,
  runShellCommand,
  truncateShellOutput
} from "./shell-helper.js";
import { isEphemeralSupportMode } from "./temp-dir.js";
import type { UpstreamMcpManager } from "./upstream-mcp-client.js";
import { renameWithRetry, requiredString } from "./system-info-helper.js";

let upstreamMcpManagerInstance: UpstreamMcpManager | null = null;

async function getUpstreamMcpManager(): Promise<UpstreamMcpManager> {
  if (isEphemeralSupportMode()) {
    throw new Error("Upstream MCP is disabled in Support Mode.");
  }
  if (!upstreamMcpManagerInstance) {
    const mod = await import("./upstream-mcp-client.js");
    upstreamMcpManagerInstance = new mod.UpstreamMcpManager();
  }
  return upstreamMcpManagerInstance;
}

export async function closeUpstreamMcpManager(): Promise<void> {
  if (upstreamMcpManagerInstance) {
    await upstreamMcpManagerInstance.closeAll();
  }
}

export function isUpstreamMcpAction(method: string): boolean {
  return (
    method === "upstream_mcp.list_tools" ||
    method === "upstream_mcp.describe_tool" ||
    method === "upstream_mcp.call_tool" ||
    method === "upstream_mcp.close"
  );
}

function parseUpstreamSpec(params: Record<string, unknown>) {
  return {
    id: requiredString(params, "id"),
    command: requiredString(params, "command"),
    args: Array.isArray(params.args) ? params.args.map(String) : undefined,
    env:
      params.env && typeof params.env === "object" && !Array.isArray(params.env)
        ? (params.env as Record<string, string>)
        : undefined,
    idleTimeoutMs: typeof params.idleTimeoutMs === "number" ? params.idleTimeoutMs : undefined
  };
}

export async function executeUpstreamMcpAction(
  method: string,
  params: Record<string, unknown>
): Promise<unknown> {
  switch (method) {
    case "upstream_mcp.list_tools": {
      const spec = parseUpstreamSpec(params);
      const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : undefined;
      const mgr = await getUpstreamMcpManager();
      return { tools: await mgr.listTools(spec, timeoutMs) };
    }
    case "upstream_mcp.describe_tool": {
      const spec = parseUpstreamSpec(params);
      const toolName = requiredString(params, "toolName");
      const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : undefined;
      const mgr = await getUpstreamMcpManager();
      const tool = await mgr.describeTool(spec, toolName, timeoutMs);
      return { found: Boolean(tool), tool };
    }
    case "upstream_mcp.call_tool": {
      const spec = parseUpstreamSpec(params);
      const toolName = requiredString(params, "toolName");
      const toolArgs =
        params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};
      const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : undefined;
      const mgr = await getUpstreamMcpManager();
      return mgr.callTool(spec, toolName, toolArgs, timeoutMs);
    }
    case "upstream_mcp.close": {
      const id = requiredString(params, "id");
      return {
        ok: true,
        id,
        closed: upstreamMcpManagerInstance
          ? upstreamMcpManagerInstance.closeSession(id, "manual stop")
          : false
      };
    }
    default:
      throw new Error(`Unsupported upstream MCP action: ${method}`);
  }
}

export async function executeShellAction(params: Record<string, unknown>): Promise<unknown> {
  const command = requiredString(params, "command");
  const cwd = typeof params.cwd === "string" && params.cwd ? params.cwd : undefined;
  const timeoutMs =
    typeof params.timeoutMs === "number"
      ? Math.min(Math.max(params.timeoutMs, 1_000), 300_000)
      : 120_000;
  const requestedShell = typeof params.shell === "string" ? params.shell : undefined;
  const maxOutputChars =
    typeof params.maxOutputChars === "number" && Number.isFinite(params.maxOutputChars)
      ? params.maxOutputChars
      : DEFAULT_MAX_SHELL_OUTPUT_CHARS;
  const invocation = await prepareShellInvocation({ command, requestedShell });

  const buildShellResult = (
    exitCode: number,
    rawStdout: string,
    rawStderr: string,
    extra?: { timedOut?: boolean; maxBufferExceeded?: boolean }
  ) => {
    const out = truncateShellOutput(rawStdout, maxOutputChars);
    const errOut = truncateShellOutput(rawStderr, maxOutputChars);
    return {
      exitCode,
      stdout: out.text,
      stderr: errOut.text,
      ...(out.truncated ? { stdoutTruncated: true, stdoutTotalChars: out.totalChars } : {}),
      ...(errOut.truncated ? { stderrTruncated: true, stderrTotalChars: errOut.totalChars } : {}),
      ...(extra?.timedOut ? { timedOut: true } : {}),
      ...(extra?.maxBufferExceeded ? { maxBufferExceeded: true } : {}),
      shell: invocation.executable,
      encoding: "utf-8"
    };
  };

  try {
    const res = await runShellCommand({
      executable: invocation.executable,
      args: invocation.args,
      cwd,
      timeoutMs,
      maxBufferBytes: 8 * 1024 * 1024,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      env: buildScrubbedShellEnv(process.env, {
        NO_COLOR: process.env.NO_COLOR || "1",
        LANG: process.env.LANG || (process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8"),
        LC_ALL: process.env.LC_ALL || (process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8")
      })
    });
    return buildShellResult(res.exitCode, res.stdout, res.stderr, {
      timedOut: res.timedOut,
      maxBufferExceeded: res.maxBufferExceeded
    });
  } finally {
    await invocation.cleanup();
  }
}

export async function movePathCrossDevice(
  src: string,
  dst: string,
  srcStat: Stats | BigIntStats,
  overwrite: boolean
): Promise<void> {
  if (srcStat.isSymbolicLink()) {
    const linkTarget = await fs.readlink(src);
    const tmpLink = `${dst}.nomsod-move.${crypto.randomUUID()}.tmp`;
    try {
      await fs.symlink(linkTarget, tmpLink);
      await renameWithRetry(tmpLink, dst);
    } catch (linkErr) {
      await fs.unlink(tmpLink).catch(() => undefined);
      throw linkErr;
    }
    await fs.unlink(src);
  } else if (srcStat.isDirectory()) {
    const rel = path.relative(src, dst);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      throw new Error("Cannot move a directory into itself.");
    }
    await fs.cp(src, dst, {
      recursive: true,
      force: overwrite,
      errorOnExist: !overwrite,
      verbatimSymlinks: true
    });
    await fs.rm(src, { recursive: true, force: true });
  } else {
    const tmpCopy = `${dst}.nomsod-move.${crypto.randomUUID()}.tmp`;
    try {
      await fs.copyFile(src, tmpCopy);
      await renameWithRetry(tmpCopy, dst);
    } catch (copyErr) {
      await fs.unlink(tmpCopy).catch(() => undefined);
      throw copyErr;
    }
    await fs.unlink(src);
  }
}

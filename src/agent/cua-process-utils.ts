import { execFile, type ChildProcessWithoutNullStreams } from "node:child_process";
import type {
  CuaKeyPressParams,
  CuaMoveCursorParams,
  CuaRunScriptParams,
  CuaRunStepsParams
} from "../shared/cua-types.js";
import { CLOSE_GRACE_MS, clampTimeout, compactArgs } from "./cua-utils.js";

export function buildCuaKeyPressCall(params: CuaKeyPressParams): {
  tool: "hotkey" | "press_key";
  args: Record<string, unknown>;
} {
  if (params.pid === undefined && !params.elementToken) {
    throw new Error("Provide pid or elementToken for background desktop_key_press.");
  }
  const rawKey = params.key.trim().toLowerCase();
  const normKey = rawKey === "enter" ? "return" : rawKey;
  const modifiers = Array.isArray(params.modifiers) ? params.modifiers : [];
  if (modifiers.length > 0) {
    const normMods = modifiers.map(m => {
      const lower = String(m).trim().toLowerCase();
      if (lower === "meta") return "cmd";
      if (lower === "alt") return "option";
      return lower;
    });
    return {
      tool: "hotkey",
      args: compactArgs({
        pid: params.pid,
        window_id: params.windowId,
        element_token: params.elementToken,
        keys: [...normMods, normKey],
        delivery_mode: params.deliveryMode,
        session: params.session
      })
    };
  }
  return {
    tool: "press_key",
    args: compactArgs({
      pid: params.pid,
      window_id: params.windowId,
      element_token: params.elementToken,
      key: normKey,
      delivery_mode: params.deliveryMode,
      session: params.session
    })
  };
}

export function buildCuaMoveCursorArgs(params: CuaMoveCursorParams): Record<string, unknown> {
  const args: Record<string, unknown> = {
    x: params.x,
    y: params.y,
    delivery_mode: params.deliveryMode,
    session: params.session
  };
  if (params.pid !== undefined && params.windowId !== undefined) {
    args.target = { kind: "window", pid: params.pid, window_id: params.windowId };
  } else if (params.pid !== undefined) {
    args.pid = params.pid;
  }
  return compactArgs(args);
}

export function buildCuaRunStepsCall(params: CuaRunStepsParams): {
  args: Record<string, unknown>;
  timeoutMs: number;
} {
  if (!Array.isArray(params.steps) || params.steps.length === 0 || params.steps.length > 64) {
    throw new Error("steps must contain 1 to 64 items.");
  }
  return {
    args: compactArgs({
      steps: params.steps,
      app: params.app,
      window: params.window,
      pid: params.pid,
      window_id: params.windowId,
      delivery_mode: params.deliveryMode,
      foreground_fallback: params.foregroundFallback,
      delay_ms: params.delayMs,
      observe: params.observe,
      session: params.session
    }),
    timeoutMs: clampTimeout(params.timeoutMs, 150_000)
  };
}

export function buildCuaRunScriptCall(params: CuaRunScriptParams): {
  args: Record<string, unknown>;
  timeoutMs: number;
} {
  if (!params.script || Buffer.byteLength(params.script, "utf8") > 65_536) {
    throw new Error("script must be non-empty and at most 65536 UTF-8 bytes.");
  }
  const scriptTimeout =
    params.timeoutMs !== undefined
      ? Math.min(Math.max(Math.trunc(params.timeoutMs), 1_000), 120_000)
      : undefined;
  return {
    args: compactArgs({
      script: params.script,
      timeout_ms: scriptTimeout,
      max_calls: params.maxCalls,
      session: params.session
    }),
    timeoutMs: clampTimeout((scriptTimeout ?? 30_000) + 30_000, 60_000)
  };
}

export async function terminateCuaChildProcess(child: ChildProcessWithoutNullStreams): Promise<void> {
  const alreadyExited = child.exitCode !== null || child.signalCode !== null;
  if (alreadyExited) {
    return;
  }
  await new Promise<void>(resolve => {
    let done = false;
    let killEscalationTimer: NodeJS.Timeout | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(forceTimer);
      if (killEscalationTimer) clearTimeout(killEscalationTimer);
      child.off("exit", finish);
      resolve();
    };

    child.once("exit", finish);
    try {
      child.stdin.end();
    } catch {}

    const signalChildTree = (sig: NodeJS.Signals) => {
      if (process.platform !== "win32" && child.pid && Number.isInteger(child.pid) && child.pid > 0) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException)?.code === "ESRCH") return;
        }
      }
      try {
        child.kill(sig);
      } catch {}
    };

    const forceTimer = setTimeout(() => {
      if (process.platform === "win32" && child.pid && Number.isInteger(child.pid) && child.pid > 0) {
        execFile(
          "taskkill",
          ["/pid", String(child.pid), "/t", "/f"],
          { windowsHide: true, timeout: 5_000 },
          () => {
            if (child.exitCode === null && child.signalCode === null) {
              try {
                child.kill("SIGKILL");
              } catch {}
            }
            finish();
          }
        );
        return;
      }
      signalChildTree("SIGTERM");
      killEscalationTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          signalChildTree("SIGKILL");
        }
        finish();
      }, 300);
      killEscalationTimer.unref();
    }, CLOSE_GRACE_MS);
    forceTimer.unref();
  });
}

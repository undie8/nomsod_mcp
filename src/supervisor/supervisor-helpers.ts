import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { SupportSessionRecord } from "../shared/support-types.js";

export function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(JSON.stringify(value));
}

export async function readRawBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new Error("request body too large");
    chunks.push(buffer);
  }

  return Buffer.concat(chunks);
}

export function parseJsonObjectBody(rawBuf: Buffer): Record<string, unknown> {
  const raw = rawBuf.toString("utf8");
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Invalid JSON request body");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid request body: expected JSON object");
  }
  return parsed as Record<string, unknown>;
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes = 2 * 1024 * 1024
): Promise<Record<string, unknown>> {
  return parseJsonObjectBody(await readRawBody(req, maxBytes));
}

export interface ShutdownClosableServer {
  close: (cb?: () => void) => void;
  closeIdleConnections?: () => void;
  closeAllConnections?: () => void;
}

export interface ShutdownStep {
  label: string;
  stop: () => Promise<unknown> | unknown;
}

export interface SupervisorShutdownDeps {
  servers: ShutdownClosableServer[];
  stopTimers: () => void;
  storeAndPeerSteps: ShutdownStep[];
  shutdownRuntime: () => Promise<unknown>;
  closeHub: () => void;
  httpGraceMs?: number;
  forceExitMs?: number;
  onForceExit?: (code: number) => void;
  onError?: (label: string, error: unknown) => void;
}

/**
 * Fault-isolated graceful supervisor shutdown:
 * 1) Stop timers and drain HTTP servers (closing idle/active connections after httpGraceMs).
 * 2) Teardown peer listener and all cluster stores concurrently via Promise.allSettled so one
 *    failing store never skips runtimeManager.shutdown() or hub.close().
 * 3) Shut down runtime workers and close the agent hub.
 * 4) If forceExitMs elapses before completion, exits with non-zero code (1).
 */
export async function executeSupervisorShutdown(
  deps: SupervisorShutdownDeps
): Promise<{ errors: Array<{ label: string; error: unknown }> }> {
  const errors: Array<{ label: string; error: unknown }> = [];
  const reportErr = (label: string, error: unknown) => {
    errors.push({ label, error });
    if (deps.onError) {
      deps.onError(label, error);
    } else {
      console.warn(`[supervisor] shutdown step "${label}" failed:`, error);
    }
  };

  try {
    deps.stopTimers();
  } catch (error) {
    reportErr("stopTimers", error);
  }

  const forceExitMs = deps.forceExitMs ?? 8_000;
  const forceExitTimer = setTimeout(() => {
    console.warn("[supervisor] graceful shutdown timed out; forcing exit with code 1");
    (deps.onForceExit ?? (code => process.exit(code)))(1);
  }, forceExitMs);
  forceExitTimer.unref();

  try {
    for (const server of deps.servers) {
      try {
        server.closeIdleConnections?.();
      } catch {}
    }

    const httpGraceMs = deps.httpGraceMs ?? 2_500;
    const closeGraceTimer = setTimeout(() => {
      for (const server of deps.servers) {
        try {
          server.closeAllConnections?.();
        } catch {}
      }
    }, httpGraceMs);
    closeGraceTimer.unref();

    await Promise.allSettled(
      deps.servers.map(
        server =>
          new Promise<void>(resolve => {
            try {
              server.close(() => resolve());
            } catch {
              resolve();
            }
          })
      )
    );
    clearTimeout(closeGraceTimer);

    const stepResults = await Promise.allSettled(
      deps.storeAndPeerSteps.map(step => Promise.resolve().then(() => step.stop()))
    );
    stepResults.forEach((res, idx) => {
      if (res.status === "rejected") {
        reportErr(deps.storeAndPeerSteps[idx].label, res.reason);
      }
    });

    try {
      await deps.shutdownRuntime();
    } catch (error) {
      reportErr("runtimeManager.shutdown", error);
    }

    try {
      deps.closeHub();
    } catch (error) {
      reportErr("hub.close", error);
    }
  } finally {
    clearTimeout(forceExitTimer);
  }

  return { errors };
}

/**
 * Wraps an async shutdown routine so concurrent or duplicate signal invocations
 * (e.g. SIGINT followed by SIGTERM) share the same in-flight promise instead of
 * triggering parallel teardowns or premature exits.
 */
export function createCoalescedShutdownRunner(run: () => Promise<number>): () => Promise<number> {
  let inFlight: Promise<number> | null = null;
  return () => {
    if (!inFlight) {
      try {
        inFlight = run();
      } catch (err) {
        inFlight = Promise.reject(err);
      }
    }
    return inFlight;
  };
}

export function psSingleQuote(value: string): string {
  return value.replace(/'/g, "''");
}

export function renderSupportRunPs1(
  root: string,
  publicBase: string,
  redeemToken: string,
  session: SupportSessionRecord
): string {
  const wsUrl = publicBase.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://") + "/agent";
  const templateCandidates = [
    path.join(root, "scripts", "windows", "support-bootstrap.ps1"),
    path.join(root, "data", "distribution", "install", "support-bootstrap.ps1")
  ];
  const templatePath = templateCandidates.find((candidate) => existsSync(candidate)) ?? templateCandidates[0];
  const template = readFileSync(templatePath, "utf8");
  return template
    .replace(/(\[string\]\$WsUrl\s*=\s*)"[^"]*"/, `$1'${psSingleQuote(wsUrl)}'`)
    .replace(/(\[string\]\$PublicBaseUrl\s*=\s*)"[^"]*"/, `$1'${psSingleQuote(publicBase)}'`)
    .replace(/(\[string\]\$RedeemToken\s*=\s*)"[^"]*"/, `$1'${psSingleQuote(redeemToken)}'`)
    .replace(/(\[string\]\$SessionId\s*=\s*)"[^"]*"/, `$1'${psSingleQuote(session.sessionId)}'`)
    .replace(
      /(\[string\]\$Persistent\s*=\s*)"[^"]*"/,
      `$1'${session.persistent ? "true" : "false"}'`
    )
    .replace(/__WS_URL__/g, psSingleQuote(wsUrl))
    .replace(/__PUBLIC_BASE_URL__/g, psSingleQuote(publicBase))
    .replace(/__REDEEM_TOKEN__/g, psSingleQuote(redeemToken))
    .replace(/__SESSION_ID__/g, psSingleQuote(session.sessionId))
    .replace(/__PERSISTENT__/g, session.persistent ? "true" : "false")
    .replace(/__LABEL__/g, psSingleQuote(session.label.replace(/[\r\n\x00]+/g, " ")));
}

export function renderSupportCmd(publicBase: string, redeemToken: string): string {
  const ps1Url = `${publicBase}/support/${encodeURIComponent(redeemToken)}/run.ps1`;
  const lines = [
    "@echo off",
    "setlocal",
    "echo Nomsod Support - Starting setup...",
    "echo Downloading setup script...",
    'set "TMP_PS1=%TEMP%\\nomsod-support-%RANDOM%-%RANDOM%.ps1"',
    `powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "$ProgressPreference='SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -UseBasicParsing -Headers @{'Cache-Control'='no-store'} -Uri '${psSingleQuote(ps1Url)}' -OutFile $env:TMP_PS1"`,
    "if errorlevel 1 (",
    "  echo.",
    "  echo [FAILED] Failed to download Nomsod Support script.",
    "  echo Press any key to close this window...",
    "  pause >nul",
    "  exit /b 1",
    ")",
    'powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%TMP_PS1%"',
    'set "INSTALL_EXIT=%ERRORLEVEL%"',
    'del /f /q "%TMP_PS1%" >nul 2>&1',
    "echo.",
    "echo Press any key to close this window...",
    "pause >nul",
    'if "%INSTALL_EXIT%"=="0" (',
    '  endlocal & (goto) 2>nul & del /f /q "%~f0" >nul 2>&1',
    ")",
    "endlocal",
    "exit /b %INSTALL_EXIT%",
    ""
  ];
  return lines.join("\r\n");
}

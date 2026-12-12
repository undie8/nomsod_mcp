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

export function parseJsonObjectBody(rawBuf: Buffer): any {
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
  return parsed;
}

export async function readJsonBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<any> {
  return parseJsonObjectBody(await readRawBody(req, maxBytes));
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

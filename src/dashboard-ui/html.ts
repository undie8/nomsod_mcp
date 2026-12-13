import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { serializeSafeBootJson, type MiniBootConfig } from "../shared/mini-contracts.js";
import { DASHBOARD_CLIENT_SCRIPT } from "./client.js";
import { DASHBOARD_STYLES } from "./styles.js";

export interface LoginPageOptions {
  title?: string;
  brandLabel?: string;
  subtitle?: string;
  loginUrl?: string;
  nextPath?: string;
  note?: string;
  styleNonce?: string;
}

export interface DashboardPageOptions {
  title?: string;
  brandLabel?: string;
  homeHref?: string;
  styleNonce?: string;
  boot?: MiniBootConfig;
  topStripHtml?: string;
  extraHeaderHtml?: string;
  extraDataJson?: { id: string; value: unknown };
  extraScripts?: string[];
}

export interface MiniShellPageOptions {
  title: string;
  brandLabel: string;
  version: string;
  email: string;
  homeHref: string;
  logoutUrl: string;
  styleNonce: string;
  scriptNonce?: string;
  extraHeaderHtml?: string;
  bodyHtml: string;
  boot?: MiniBootConfig;
  extraDataJson?: { id: string; value: unknown };
  scripts?: string[];
}

export function buildDashboardCsp(scriptNonce?: string, styleNonce?: string): string {
  if (styleNonce) {
    const scriptSrc = scriptNonce ? `'nonce-${scriptNonce}'` : "'none'";
    return [
      "default-src 'self'",
      `style-src 'nonce-${styleNonce}'`,
      `script-src ${scriptSrc}`,
      "object-src 'none'",
      "connect-src 'self'",
      "img-src 'self'",
      "font-src 'self'",
      "media-src 'none'",
      "worker-src 'none'",
      "manifest-src 'none'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'self'"
    ].join("; ");
  }
  const scriptSrc = scriptNonce ? `'self' 'nonce-${scriptNonce}'` : "'none'";
  return `default-src 'self'; style-src 'unsafe-inline'; script-src ${scriptSrc}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`;
}

export const DASHBOARD_CSP = buildDashboardCsp();

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderJsonScriptTag(id: string, value: unknown): string {
  const open = "<" + `script id="${escapeHtml(id)}" type="application/json">`;
  const close = "</" + "script>";
  return `${open}${serializeSafeBootJson(value)}${close}`;
}

function renderNonceScriptTag(code: string, scriptNonce?: string): string {
  const attr = scriptNonce ? ` nonce="${escapeHtml(scriptNonce)}"` : "";
  const open = "<" + `script${attr}>`;
  const close = "</" + "script>";
  return `${open}\n${code}\n${close}`;
}

export function sendHtml(
  res: ServerResponse,
  status: number,
  html: string,
  extraHeaders?: Record<string, string>,
  cspNonce?: string,
  styleNonce?: string
): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": styleNonce ? "private, no-store" : "no-store",
    ...(styleNonce ? { pragma: "no-cache" } : {}),
    "content-security-policy": buildDashboardCsp(cspNonce, styleNonce),
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    ...(extraHeaders || {})
  });
  res.end(html);
}

export function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer"
  });
  res.end(JSON.stringify(value));
}

export function isSameOriginAction(
  req: IncomingMessage,
  url: URL,
  requireActionHeader = true,
  configuredPublicBaseUrl?: string
): boolean {
  if (requireActionHeader && String(req.headers["x-nomsod-action"] || "") !== "1") return false;
  const secFetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return false;
  }
  const originHeader = String(req.headers.origin || "").trim();
  if (!originHeader) return false;
  let originUrl: URL;
  try {
    originUrl = new URL(originHeader);
  } catch {
    return false;
  }
  if (originUrl.protocol !== "https:" && originUrl.protocol !== "http:") return false;
  const originHost = originUrl.host.toLowerCase();

  let publicUrl: URL | undefined;
  if (configuredPublicBaseUrl) {
    try {
      const parsed = new URL(configuredPublicBaseUrl.trim());
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        publicUrl = parsed;
      }
    } catch {
      // Ignore malformed configuredPublicBaseUrl
    }
  }
  if (publicUrl && originHost === publicUrl.host.toLowerCase() && publicUrl.protocol === "https:") {
    if (originUrl.protocol !== "https:") return false;
  }

  const remote = req.socket?.remoteAddress || "";
  const isLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  const directHost = String(req.headers.host || url.host || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  if (directHost && originHost === directHost) {
    const rawProto = String((isLoopback ? req.headers["x-forwarded-proto"] : undefined) || "")
      .split(",")[0]
      .trim()
      .toLowerCase();
    if (rawProto === "https" && originUrl.protocol !== "https:") return false;
    return true;
  }
  if (isLoopback && publicUrl) {
    if (originUrl.origin.toLowerCase() === publicUrl.origin.toLowerCase()) {
      return true;
    }
  }
  return false;
}

export async function readJsonBody(req: IncomingMessage, maxBytes = 8192): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error("payload_too_large");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("invalid_json_object");
  }
  return parsed as Record<string, unknown>;
}

export function resolveRequestBaseUrl(req: IncomingMessage, url: URL, configured?: string): string {
  if (configured && /^https?:\/\//i.test(configured.trim())) {
    return configured.trim().replace(/\/$/, "");
  }
  const remote = req.socket?.remoteAddress || "";
  const trustForwarded = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  const rawHost = trustForwarded
    ? (req.headers["x-forwarded-host"] || req.headers.host || url.host || "")
    : (req.headers.host || url.host || "");
  const rawProto = trustForwarded
    ? (req.headers["x-forwarded-proto"] || url.protocol.replace(":", "") || "http")
    : (url.protocol.replace(":", "") || "http");
  const host = String(rawHost).split(",")[0].trim();
  const proto = String(rawProto).split(",")[0].trim();
  return `${proto}://${host}`.replace(/\/$/, "");
}

export function renderLoginPage(
  version: string,
  googleEnabled: boolean,
  opts?: LoginPageOptions
): string {
  const title = opts?.title ?? "Nomsod MCP — Sign In";
  const brandLabel = opts?.brandLabel ?? "Nomsod MCP";
  const subtitle = opts?.subtitle ?? "Cluster Console";
  const baseLoginUrl = opts?.loginUrl ?? "/dashboard/login";
  const loginHref =
    opts?.nextPath && opts.nextPath.startsWith("/") && !opts.nextPath.startsWith("//")
      ? `${baseLoginUrl}?next=${encodeURIComponent(opts.nextPath)}`
      : baseLoginUrl;
  const note = opts?.note ?? "Owner email allowlist required. No static secrets exposed.";
  const styleAttr = opts?.styleNonce ? ` nonce="${escapeHtml(opts.styleNonce)}"` : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<link rel="icon" type="image/png" href="/favicon.png" />
<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
<title>${escapeHtml(title)}</title>
<style${styleAttr}>
  :root {
    color-scheme: light dark;
    --bg: #fafafa; --surface: #ffffff; --border: #e4e4e7;
    --text: #09090b; --text-2: #52525b; --btn-bg: #18181b; --btn-fg: #fafafa; --btn-hover: #27272a;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #09090b; --surface: #111113; --border: #27272a;
      --text: #fafafa; --text-2: #a1a1aa; --btn-bg: #fafafa; --btn-fg: #09090b; --btn-hover: #e4e4e7;
    }
  }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center; padding:16px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: var(--bg); color: var(--text); }
  .card { width: 100%; max-width: 340px; background: var(--surface); border: 1px solid var(--border);
    border-radius: 10px; padding: 24px 20px; }
  h1 { margin: 0 0 4px; font-size: 16px; font-weight: 600; letter-spacing: -0.01em; }
  .sub { color: var(--text-2); font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; margin: 0 0 18px; }
  .btn { display:block; width:100%; text-align:center; padding: 9px 14px; border-radius: 7px;
    background: var(--btn-bg); color: var(--btn-fg); text-decoration:none; font-weight: 500; font-size: 13px; }
  .btn:hover { background: var(--btn-hover); }
  .note { margin: 14px 0 0; font-size: 12px; color: var(--text-2); line-height: 1.45; }
</style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(brandLabel)}</h1>
    <p class="sub">v${escapeHtml(version)} &middot; ${escapeHtml(subtitle)}</p>
    ${
      googleEnabled
        ? `<a class="btn" href="${escapeHtml(loginHref)}">Sign in with Google</a>
           <p class="note">${escapeHtml(note)}</p>`
        : `<p class="note">Google Email Sign-In is not configured on this node.</p>`
    }
  </div>
</body>
</html>`;
}

export function renderDashboardPage(
  version: string,
  email: string,
  scriptNonce?: string,
  opts?: DashboardPageOptions
): string {
  const title = opts?.title ?? "Nomsod MCP";
  const brandLabel = opts?.brandLabel ?? "Nomsod MCP";
  const showWorkers = opts?.boot ? opts.boot.capabilities.showWorkers : true;
  const logoutUrl = opts?.boot ? opts.boot.logoutUrl : "/dashboard/logout";
  const styleAttr = opts?.styleNonce ? ` nonce="${escapeHtml(opts.styleNonce)}"` : "";
  const brandHeading = opts?.homeHref
    ? `<a class="brand-link" href="${escapeHtml(opts.homeHref)}"><h1>${escapeHtml(brandLabel)}</h1></a>`
    : `<h1>${escapeHtml(brandLabel)}</h1>`;
  const bootTag = opts?.boot ? `${renderJsonScriptTag("nomsodBoot", opts.boot)}\n` : "";
  const extraDataTag = opts?.extraDataJson
    ? `${renderJsonScriptTag(opts.extraDataJson.id, opts.extraDataJson.value)}\n`
    : "";
  const extraScriptTags = (opts?.extraScripts ?? [])
    .map(code => `${renderNonceScriptTag(code, scriptNonce)}\n`)
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<link rel="icon" type="image/png" href="/favicon.png" />
<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
<title>${escapeHtml(title)}</title>
<style${styleAttr}>
${DASHBOARD_STYLES}
</style>
</head>
<body>
<header>
  <div class="head-inner">
    <div class="brand">
      ${brandHeading}
      <span class="ver">v${escapeHtml(version)}</span>
      <button id="statusChip" type="button" class="status-chip" aria-haspopup="dialog" aria-label="Cluster sync status" title="Cluster Sync Status"><span class="dot"></span><span>Loading</span></button>
    </div>
    <div class="head-right">
      ${opts?.extraHeaderHtml ?? ""}
      <!--email_off--><span class="email">${escapeHtml(email)}</span><!--/email_off-->
      <button id="cmdPaletteBtn" type="button" class="btn-ghost cmd-trigger" title="Command Palette (Ctrl/Cmd+K or /)" aria-label="Open Command Palette"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg><span class="cmd-kbd">⌘K</span></button>
      ${showWorkers ? `<a href="/workers" class="no-underline"><button type="button" class="btn-ghost">Workers</button></a>` : ""}
      <button id="refreshBtn" type="button" class="btn-ghost">Refresh</button>
      <form method="POST" action="${escapeHtml(logoutUrl)}" class="logout-form">
        <button type="submit">Sign out</button>
      </form>
    </div>
  </div>
</header>

<main>
  ${opts?.topStripHtml ?? ""}
  <div id="alertBar" class="alert-bar"></div>

  <section class="overview-bar">
    <div id="nodesRow" class="nodes-row"></div>
    <div id="statsRow" class="stats-row"></div>
  </section>

  <section class="mcp-bar">
    <div class="mcp-left">
      <span class="mcp-label">MCP</span>
      <span id="mcpUrlText" class="mcp-url">...</span>
    </div>
    <div class="mcp-actions">
      <button id="copyMcpBtn" type="button">Copy</button>
      <button id="openInstallTabBtn" type="button" class="btn-ghost">Install</button>
    </div>
  </section>

  <section class="panel">
    <div class="toolbar">
      <div class="tabs">
        <button class="tab active" data-tab="sessions" type="button">Sessions</button>
        <button class="tab" data-tab="devices" type="button">Devices</button>
        <button class="tab" data-tab="memories" type="button">Memories</button>
        <button class="tab" data-tab="skills" type="button">Profile</button>
        <button class="tab" data-tab="integrations" type="button">Integrations</button>
        <button class="tab" data-tab="activity" type="button">Activity</button>
        <button class="tab" data-tab="install" type="button">Install</button>
      </div>
      <input id="searchBox" class="search" type="search" placeholder="Filter..." />
    </div>
    <div id="listContainer"></div>
  </section>
</main>

<div id="modalBackdrop" class="modal-backdrop" role="dialog" aria-modal="true">
  <div class="modal">
    <div class="modal-head">
      <div class="modal-title-wrap">
        <h2 id="modalTitle" class="modal-title"></h2>
        <div id="modalSub" class="modal-sub"></div>
      </div>
      <div id="modalActions" class="modal-actions"></div>
    </div>
    <div id="modalBody" class="modal-body"></div>
  </div>
</div>

<div id="cmdBackdrop" class="cmd-backdrop" role="dialog" aria-modal="true" aria-label="Command Palette">
  <div class="cmd-card">
    <div class="cmd-head">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
      <input id="cmdInput" class="cmd-input" type="search" placeholder="Jump to tab, device, session, memory, or action..." autocomplete="off" />
      <span class="cmd-kbd">Esc</span>
    </div>
    <div id="cmdList" class="cmd-list"></div>
    <div class="cmd-foot">
      <span>↑↓ Navigate · ↵ Select · Esc Close</span>
      <span>Nomsod Command Palette</span>
    </div>
  </div>
</div>

<div id="dialogBackdrop" class="dialog-backdrop" role="alertdialog" aria-modal="true">
  <div class="dialog-card">
    <div class="dialog-head">
      <h3 id="dialogTitle" class="dialog-title"></h3>
      <p id="dialogMsg" class="dialog-msg"></p>
    </div>
    <div id="dialogInputWrap" class="dialog-input-wrap is-hidden">
      <input id="dialogInput" class="dialog-input" type="text" />
    </div>
    <div class="dialog-foot">
      <button id="dialogCancelBtn" type="button" class="btn-ghost">Cancel</button>
      <button id="dialogConfirmBtn" type="button" class="btn-primary">Confirm</button>
    </div>
  </div>
</div>

<div id="toast" class="toast" role="status" aria-live="polite"></div>

${bootTag}${extraDataTag}<script${scriptNonce ? ` nonce="${escapeHtml(scriptNonce)}"` : ""}>
${DASHBOARD_CLIENT_SCRIPT}
</script>
${extraScriptTags}</body>
</html>`;
}

export function renderMiniShellPage(opts: MiniShellPageOptions): string {
  const bootTag = opts.boot ? `${renderJsonScriptTag("nomsodBoot", opts.boot)}\n` : "";
  const extraDataTag = opts.extraDataJson
    ? `${renderJsonScriptTag(opts.extraDataJson.id, opts.extraDataJson.value)}\n`
    : "";
  const scriptTags = (opts.scripts ?? [])
    .map(code => `${renderNonceScriptTag(code, opts.scriptNonce)}\n`)
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(opts.title)}</title>
<style nonce="${escapeHtml(opts.styleNonce)}">
${DASHBOARD_STYLES}
</style>
</head>
<body>
<header>
  <div class="head-inner">
    <div class="brand">
      <a class="brand-link" href="${escapeHtml(opts.homeHref)}"><h1>${escapeHtml(opts.brandLabel)}</h1></a>
      <span class="ver">v${escapeHtml(opts.version)}</span>
    </div>
    <div class="head-right">
      ${opts.extraHeaderHtml ?? ""}
      <!--email_off--><span class="email">${escapeHtml(opts.email)}</span><!--/email_off-->
      <form method="POST" action="${escapeHtml(opts.logoutUrl)}" class="logout-form">
        <button type="submit">Sign out</button>
      </form>
    </div>
  </div>
</header>

<main>
${opts.bodyHtml}
</main>

<div id="modalBackdrop" class="modal-backdrop" role="dialog" aria-modal="true">
  <div class="modal">
    <div class="modal-head">
      <div class="modal-title-wrap">
        <h2 id="modalTitle" class="modal-title"></h2>
        <div id="modalSub" class="modal-sub"></div>
      </div>
      <div id="modalActions" class="modal-actions"></div>
    </div>
    <div id="modalBody" class="modal-body"></div>
  </div>
</div>

<div id="dialogBackdrop" class="dialog-backdrop" role="alertdialog" aria-modal="true">
  <div class="dialog-card">
    <div class="dialog-head">
      <h3 id="dialogTitle" class="dialog-title"></h3>
      <p id="dialogMsg" class="dialog-msg"></p>
    </div>
    <div id="dialogInputWrap" class="dialog-input-wrap is-hidden">
      <input id="dialogInput" class="dialog-input" type="text" />
    </div>
    <div class="dialog-foot">
      <button id="dialogCancelBtn" type="button" class="btn-ghost">Cancel</button>
      <button id="dialogConfirmBtn" type="button" class="btn-primary">Confirm</button>
    </div>
  </div>
</div>

<div id="toast" class="toast" role="status" aria-live="polite"></div>

${bootTag}${extraDataTag}${scriptTags}</body>
</html>`;
}

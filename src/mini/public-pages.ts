import { escapeHtml } from "../dashboard-ui/html.js";

const PUBLIC_PAGE_STYLES = `
:root {
  color-scheme: dark;
  --bg: #0a0a0c;
  --panel: #121216;
  --panel-2: #18181d;
  --border: #26262e;
  --text: #f4f4f6;
  --muted: #a1a1aa;
  --accent: #f4f4f6;
  --accent-text: #0a0a0c;
  --ok-bg: #102a1d;
  --ok-bd: #1d573a;
  --ok-fg: #7de2ad;
  --warn-bg: #2a2110;
  --warn-bd: #5e471c;
  --warn-fg: #f3cc7a;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
}
a { color: #d4d4dc; }
a:hover { color: #ffffff; }
.topbar {
  border-bottom: 1px solid var(--border);
  background: rgba(10, 10, 12, 0.92);
}
.topbar-inner {
  max-width: 920px;
  margin: 0 auto;
  padding: 14px 20px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.brand {
  display: flex;
  align-items: center;
  gap: 8px;
  text-decoration: none;
  color: var(--text);
  font-weight: 700;
  font-size: 16px;
}
.ver {
  font-size: 12px;
  color: var(--muted);
  font-weight: 500;
}
.nav-links {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.btn, .btn-primary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 8px 14px;
  border-radius: 8px;
  font-size: 13px;
  font-weight: 600;
  text-decoration: none;
  border: 1px solid var(--border);
  background: var(--panel-2);
  color: var(--text);
  cursor: pointer;
}
.btn:hover { border-color: #3f3f4a; background: #202027; }
.btn-primary {
  background: var(--accent);
  color: var(--accent-text);
  border-color: var(--accent);
}
.btn-primary:hover { background: #e2e2e7; color: #0a0a0c; }
.wrap {
  max-width: 920px;
  margin: 0 auto;
  padding: 32px 20px 56px;
}
.wrap-narrow {
  max-width: 720px;
}
h1 {
  margin: 0 0 8px;
  font-size: 28px;
  line-height: 1.2;
  letter-spacing: -0.02em;
}
h2 {
  margin: 26px 0 8px;
  font-size: 17px;
  line-height: 1.3;
}
h3 {
  margin: 0 0 6px;
  font-size: 15px;
}
.lead {
  margin: 0 0 22px;
  color: var(--muted);
  font-size: 15px;
}
.badges {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 24px;
}
.badge {
  font-size: 12px;
  padding: 3px 10px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--panel);
  color: var(--muted);
}
.badge-ok {
  background: var(--ok-bg);
  border-color: var(--ok-bd);
  color: var(--ok-fg);
}
.badge-warn {
  background: var(--warn-bg);
  border-color: var(--warn-bd);
  color: var(--warn-fg);
}
.steps {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 12px;
  margin: 0 0 24px;
}
.step {
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 16px;
}
.step-num {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border-radius: 999px;
  background: var(--panel-2);
  border: 1px solid var(--border);
  font-size: 12px;
  font-weight: 700;
  margin-bottom: 8px;
}
.step p, .card p {
  margin: 6px 0 0;
  color: var(--muted);
  font-size: 13.5px;
}
.grid-2 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
  gap: 16px;
  margin-bottom: 20px;
}
.card {
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 20px;
}
.card-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 14px;
}
.cmd-label {
  margin-top: 14px;
  font-size: 12px;
  color: var(--muted);
}
pre {
  margin: 6px 0 0;
  padding: 10px 12px;
  background: #09090b;
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow-x: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.45;
  color: #e4e4e7;
  white-space: pre-wrap;
  word-break: break-all;
}
.legal-card {
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 24px 26px;
}
.legal-card p, .legal-card li {
  color: #d4d4dc;
  font-size: 14px;
}
.legal-card ul {
  padding-left: 20px;
  margin: 8px 0 12px;
}
.meta-date {
  font-size: 12.5px;
  color: var(--muted);
  margin-bottom: 16px;
}
.notice {
  margin-bottom: 20px;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--warn-bd);
  background: var(--warn-bg);
  color: var(--warn-fg);
  font-size: 13.5px;
}
footer {
  max-width: 920px;
  margin: 0 auto;
  padding: 20px;
  border-top: 1px solid var(--border);
  display: flex;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  font-size: 12.5px;
  color: var(--muted);
}
.foot-links {
  display: flex;
  gap: 16px;
  flex-wrap: wrap;
}
`;

function renderPublicLayout(opts: {
  title: string;
  version: string;
  styleNonce: string;
  narrow?: boolean;
  bodyHtml: string;
}): string {
  const wrapClass = opts.narrow ? "wrap wrap-narrow" : "wrap";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<link rel="icon" type="image/png" href="/favicon.png" />
<link rel="icon" type="image/x-icon" href="/favicon.ico" />
<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
<title>${escapeHtml(opts.title)}</title>
<style nonce="${escapeHtml(opts.styleNonce)}">
${PUBLIC_PAGE_STYLES}
</style>
</head>
<body>
<header class="topbar">
  <div class="topbar-inner">
    <a class="brand" href="/download"><span>Nomsod Mini</span><span class="ver">v${escapeHtml(opts.version)}</span></a>
    <nav class="nav-links" aria-label="Public navigation">
      <a class="btn" href="/download">Download</a>
      <a class="btn-primary" href="/portal">Open Web Portal</a>
    </nav>
  </div>
</header>
<main class="${wrapClass}">
${opts.bodyHtml}
</main>
<footer>
  <span>Nomsod Mini · Self-hosted device workspace</span>
  <div class="foot-links">
    <a href="/download">Download</a>
    <a href="/portal">Web Portal</a>
    <a href="/privacy">Privacy Policy</a>
    <a href="/terms">Terms of Service</a>
    <a href="https://nomsod.net">nomsod.net</a>
  </div>
</footer>
</body>
</html>`;
}

export function renderMiniDownloadPage(opts: {
  miniPublicUrl: string;
  serverVersion: string;
  agentVersion?: string;
  nodeMinVersion?: string;
  agentDownloadReady: boolean;
  styleNonce: string;
}): string {
  const origin = opts.miniPublicUrl.replace(/\/+$/, "");
  const displayVer = opts.agentVersion || opts.serverVersion;
  const nodeMin = opts.nodeMinVersion || "22";
  const psCmd = `$f = Join-Path $env:TEMP 'install-nomsod-mini.ps1'; Invoke-WebRequest -UseBasicParsing -Uri '${origin}/install/windows.ps1' -OutFile $f; try { & powershell -NoProfile -ExecutionPolicy Bypass -File $f -Yes } finally { Remove-Item -Force -ErrorAction SilentlyContinue $f }`;
  const macCmd = `f="$(mktemp)"; curl -fsSL '${origin}/install/unix.sh' -o "$f" && sh "$f" --yes; rc=$?; rm -f "$f"; (exit $rc)`;
  const pendingHtml = opts.agentDownloadReady
    ? ""
    : `<div class="notice">The agent package bundle is not currently published on this server. Check back shortly or contact your administrator.</div>`;

  return renderPublicLayout({
    title: "Download Nomsod Mini",
    version: opts.serverVersion,
    styleNonce: opts.styleNonce,
    bodyHtml: `<h1>Install Nomsod Mini</h1>
<p class="lead">Connect your Windows or macOS computer to your invited Nomsod Mini workspace using Google Sign-In — no manual token copy-paste required.</p>
<div class="badges">
  <span class="badge ${opts.agentDownloadReady ? "badge-ok" : "badge-warn"}">${opts.agentDownloadReady ? `Ready · v${escapeHtml(displayVer)}` : "Package pending"}</span>
  <span class="badge">Requires Node.js ${escapeHtml(nodeMin)}+</span>
  <span class="badge">Per-user install (no admin required)</span>
  <span class="badge">Tray / Menu Bar control included</span>
</div>
${pendingHtml}
<section class="steps" aria-label="Setup steps">
  <div class="step">
    <div class="step-num">1</div>
    <h3>Get Invited</h3>
    <p>Ask your administrator to add your Google email to Nomsod Mini. You only need to do this once.</p>
  </div>
  <div class="step">
    <div class="step-num">2</div>
    <h3>Run the Installer</h3>
    <p>Download the setup file for your computer below (make sure Node.js ${escapeHtml(nodeMin)}+ is installed first).</p>
  </div>
  <div class="step">
    <div class="step-num">3</div>
    <h3>Sign In &amp; Copy MCP URL</h3>
    <p>Sign in with Google from the Nomsod Mini tray or menu bar icon, then click <strong>Copy MCP URL (for Gemini)</strong>.</p>
  </div>
</section>
<section class="grid-2" aria-label="Desktop downloads">
  <article class="card">
    <h3>Windows (10 / 11)</h3>
    <p>Installs the user-scope agent into <code>%LOCALAPPDATA%\\NomsodMini</code>, builds the native <strong>Nomsod Mini Control</strong> tray app locally, sets autostart, and opens Google Sign-In.</p>
    <div class="card-actions">
      <a class="btn-primary" href="/install/NomsodMiniSetup.cmd" download="NomsodMiniSetup.cmd">Download Windows Setup (.cmd)</a>
    </div>
    <div class="cmd-label">Or run in PowerShell:</div>
    <pre>${escapeHtml(psCmd)}</pre>
  </article>
  <article class="card">
    <h3>macOS (Apple Silicon / Intel)</h3>
    <p>Installs the user-scope agent into <code>~/.local/share/nomsod-mini</code>, sets up the <strong>Nomsod Mini</strong> menu bar app and LaunchAgents, and opens Google Sign-In.</p>
    <div class="card-actions">
      <a class="btn-primary" href="/install/NomsodMiniSetup.command" download="NomsodMiniSetup.command">Download macOS Setup (.command)</a>
    </div>
    <div class="cmd-label">Or run in Terminal (recommended if macOS blocks downloaded scripts):</div>
    <pre>${escapeHtml(macCmd)}</pre>
  </article>
</section>
<section class="card">
  <h3>Prerequisites &amp; Headless Linux</h3>
  <p>Need Node.js ${escapeHtml(nodeMin)} LTS? Download it from <a href="https://nodejs.org" target="_blank" rel="noopener noreferrer">nodejs.org</a>, install with default options, then run the setup file above.</p>
  <p>Installing on headless Linux or automating deployment with a one-time 10-minute enrollment token? Sign in to the <a href="/portal">Web Portal</a> and open the <strong>Install</strong> tab inside your workspace.</p>
</section>`
  });
}

export function renderMiniPrivacyPage(opts: {
  serverVersion: string;
  styleNonce: string;
}): string {
  return renderPublicLayout({
    title: "Privacy Policy — Nomsod Mini",
    version: opts.serverVersion,
    styleNonce: opts.styleNonce,
    narrow: true,
    bodyHtml: `<article class="legal-card">
  <h1>Privacy Policy</h1>
  <div class="meta-date">Effective date: December 13, 2026</div>
  <p>Nomsod Mini is a private, invite-only remote workspace service operated under <strong>nomsod.net</strong>. This policy describes the limited information processed when you sign in and connect a computer.</p>

  <h2>1. Google Account Data Accessed</h2>
  <p>Nomsod Mini uses Google Sign-In strictly with minimal OpenID Connect scopes (<code>openid</code> and <code>email</code>). We receive your verified Google email address and unique Google subject identifier (<code>sub</code>) solely to confirm that your email has been invited and to authenticate access to your own workspace and connected MCP clients.</p>
  <p>Nomsod Mini does <strong>not</strong> request access to Gmail, Google Drive, Google Calendar, Contacts, Photos, or any other Google Workspace user data.</p>

  <h2>2. Workspace &amp; Device Information Stored</h2>
  <ul>
    <li><strong>Account record:</strong> invited Google email address, display name, bound Google subject identifier, and account status.</li>
    <li><strong>Device enrollment record:</strong> computer display name, generated device identifier, operating system platform, hashed device authentication token, and last-seen connection timestamp.</li>
    <li><strong>Workspace metadata &amp; audit logs:</strong> workspace configuration, remote admin access mode (<code>managed</code>, <code>on-demand</code>, or <code>disabled</code>), sessions/memories/skills saved inside your isolated workspace, and security audit entries (sign-ins, device enrollments, revocations, and operator actions).</li>
  </ul>

  <h2>3. How Data Is Used &amp; Shared</h2>
  <p>Information is used exclusively to authenticate users, route authorized MCP requests to your enrolled computers, enforce device/storage quotas, and maintain auditability. We do not sell, rent, or use your data for advertising or third-party analytics.</p>

  <h2>4. Retention, Access Control &amp; Export</h2>
  <p>All service records are stored on self-hosted Nomsod Mini infrastructure isolated per workspace. You may inspect admin access audit events, adjust administrator access mode (<code>managed</code>, <code>on-demand</code>, or <code>disabled</code>), revoke connected devices, or download a sanitized <code>.tar.gz</code> export of your workspace at any time from the <a href="/portal">Web Portal</a>. Signing out from the desktop tray app deletes local device credentials from your computer.</p>

  <h2>5. Contact</h2>
  <p>For account removal, privacy questions, or revocation assistance, contact your Nomsod Mini workspace administrator or visit <a href="https://nomsod.net">nomsod.net</a>.</p>
</article>`
  });
}

export function renderMiniTermsPage(opts: {
  serverVersion: string;
  styleNonce: string;
}): string {
  return renderPublicLayout({
    title: "Terms of Service — Nomsod Mini",
    version: opts.serverVersion,
    styleNonce: opts.styleNonce,
    narrow: true,
    bodyHtml: `<article class="legal-card">
  <h1>Terms of Service</h1>
  <div class="meta-date">Effective date: December 13, 2026</div>
  <p>By signing in to Nomsod Mini or installing the Nomsod Mini desktop agent, you agree to these terms.</p>

  <h2>1. Invite-Only Access</h2>
  <p>Access to Nomsod Mini requires an active invitation assigned to your Google email address by the service administrator. Accounts are personal to the invited user and may not be shared or transferred without administrator approval.</p>

  <h2>2. Authorized Devices Only</h2>
  <p>You may enroll only computers that you own or are explicitly authorized to manage. You are responsible for reviewing sign-in approval prompts before authorizing a computer and for revoking any lost, replaced, or shared device through the <a href="/portal">Web Portal</a>.</p>

  <h2>3. Remote Access Modes</h2>
  <p>New workspaces start in <code>managed</code> administrator access mode to allow troubleshooting and support. As the workspace owner, you can switch to time-limited <code>on-demand</code> access or <code>disabled</code> access at any time from the Web Portal.</p>

  <h2>4. Acceptable Use &amp; Suspension</h2>
  <p>You agree not to misuse the service, attempt to bypass workspace isolation or quotas, interfere with other workspaces, or use enrolled agents for unlawful activity. The administrator may suspend or revoke access, workspaces, or device tokens immediately to protect system security and integrity.</p>

  <h2>5. Service Availability</h2>
  <p>Nomsod Mini is provided on an &ldquo;as is&rdquo; and &ldquo;as available&rdquo; basis without warranties of uninterrupted operation. Export important workspace metadata periodically using the built-in archive download tool.</p>

  <h2>6. Operator Information</h2>
  <p>Operated privately at <strong>nomsod.net</strong>. For support or questions regarding these terms, contact your workspace administrator.</p>
</article>`
  });
}

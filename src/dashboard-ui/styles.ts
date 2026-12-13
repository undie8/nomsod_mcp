export const DASHBOARD_STYLES = `
  :root {
    color-scheme: light dark;
    --bg: #fafafa;
    --surface: #ffffff;
    --subtle: #f4f4f5;
    --hover: #f4f4f5;
    --border: #e4e4e7;
    --border-strong: #d4d4d8;
    --text: #09090b;
    --text-2: #52525b;
    --text-3: #71717a;
    --ok: #16a34a;
    --warn: #d97706;
    --err: #dc2626;
    --done-bg: #f0fdf4;
    --done-border: #bbf7d0;
    --done-fg: #15803d;
    --done-hover: #dcfce7;
    --inv-bg: #18181b;
    --inv-fg: #fafafa;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #09090b;
      --surface: #111113;
      --subtle: #18181b;
      --hover: #18181b;
      --border: #27272a;
      --border-strong: #3f3f46;
      --text: #fafafa;
      --text-2: #a1a1aa;
      --text-3: #71717a;
      --ok: #22c55e;
      --warn: #f59e0b;
      --err: #f87171;
      --done-bg: #0b2417;
      --done-border: #194d33;
      --done-fg: #86efac;
      --done-hover: #103321;
      --inv-bg: #fafafa;
      --inv-fg: #09090b;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    font-size: 13px;
    background: var(--bg);
    color: var(--text);
    line-height: 1.4;
    -webkit-font-smoothing: antialiased;
  }
  button, input, select { font: inherit; color: inherit; }
  button {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 5px 9px;
    font-size: 12px;
    cursor: pointer;
    line-height: 1.2;
    transition: background .12s ease, border-color .12s ease;
  }
  button:hover { background: var(--hover); border-color: var(--border-strong); }
  button:disabled { opacity: 0.5; cursor: wait; }
  .btn-primary { background: var(--inv-bg); color: var(--inv-fg); border-color: var(--inv-bg); font-weight: 500; }
  .btn-primary:hover { opacity: 0.88; background: var(--inv-bg); border-color: var(--inv-bg); }
  .btn-ghost { background: transparent; border-color: transparent; color: var(--text-2); }
  .btn-ghost:hover { background: var(--subtle); color: var(--text); border-color: transparent; }
  .btn-link {
    display: inline-flex; align-items: center; gap: 4px; text-decoration: none;
    color: var(--text-2); font-size: 12px; padding: 5px 8px; border-radius: 6px;
    border: 1px solid transparent;
  }
  .btn-link:hover { background: var(--subtle); color: var(--text); }
  .no-underline { text-decoration: none; }
  .logout-form { margin: 0; }
  .modal-title-wrap { min-width: 0; flex: 1; }
  .is-hidden { display: none; }
  .brand-link { color: inherit; text-decoration: none; }
  .brand-link:hover { opacity: 0.82; }

  /* Sticky compact header */
  header {
    position: sticky; top: 0; z-index: 20;
    background: var(--bg);
    border-bottom: 1px solid var(--border);
  }
  .head-inner {
    max-width: 980px; margin: 0 auto; padding: 0 14px; height: 44px;
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
  }
  .brand { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .brand h1 { margin: 0; font-size: 14px; font-weight: 600; letter-spacing: -0.01em; white-space: nowrap; }
  .ver { font-family: var(--mono); font-size: 11px; color: var(--text-3); }
  .status-chip {
    display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px; color: var(--text-2); white-space: nowrap;
    background: transparent; border: 1px solid transparent; padding: 2px 7px; border-radius: 999px; cursor: pointer;
  }
  .status-chip:hover { border-color: var(--border); background: var(--subtle); color: var(--text); }
  .status-chip:focus-visible { outline: 2px solid var(--border-strong); outline-offset: 1px; }
  .status-chip.warn { border-color: var(--warn); color: var(--warn); }
  .status-chip.static-chip { cursor: default; }
  .status-chip.static-chip:hover { border-color: transparent; background: transparent; color: var(--text-2); }
  .dot { width: 6px; height: 6px; border-radius: 999px; background: var(--text-3); flex-shrink: 0; }
  .dot.ok { background: var(--ok); }
  .dot.warn { background: var(--warn); }
  .dot.err { background: var(--err); }
  .head-right { display: flex; align-items: center; gap: 6px; }
  .email { font-size: 12px; color: var(--text-3); max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  @media (max-width: 560px) { .email { display: none; } }
  @media (max-width: 480px) { .ver { display: none; } }

  main { max-width: 980px; margin: 0 auto; padding: 12px 14px 40px; display: grid; gap: 10px; }

  /* Mini cluster switcher strip, inline bars, and launcher */
  .mini-strip {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
    background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 7px 10px;
  }
  .mini-strip-left, .mini-strip-right { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
  .mini-context-label { font-size: 11.5px; color: var(--text-2); font-weight: 500; margin-right: 4px; }
  .cluster-pill {
    display: inline-flex; align-items: center; gap: 5px; text-decoration: none;
    padding: 4px 8px; border-radius: 6px; border: 1px solid var(--border);
    background: var(--bg); color: var(--text-2); font-size: 12px;
  }
  .cluster-pill:hover { border-color: var(--border-strong); color: var(--text); }
  .cluster-pill.active { background: var(--inv-bg); color: var(--inv-fg); border-color: var(--inv-bg); font-weight: 500; }
  .badge-pill {
    display: inline-flex; align-items: center; padding: 1px 6px; border-radius: 999px;
    font-family: var(--mono); font-size: 10px; border: 1px solid var(--border);
    background: var(--subtle); color: var(--text-2); text-transform: lowercase;
  }
  .badge-ok { border-color: var(--done-border); background: var(--done-bg); color: var(--done-fg); }
  .badge-warn { border-color: var(--warn); color: var(--warn); background: transparent; }
  .badge-err { border-color: var(--err); color: var(--err); background: transparent; }
  .mini-admin-bar {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
    background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px;
  }
  .mini-admin-group { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .mini-input, .mini-select {
    background: var(--bg); border: 1px solid var(--border); border-radius: 6px;
    padding: 4px 8px; font-size: 12px; color: var(--text);
  }
  .inline-banner {
    padding: 8px 10px; border-radius: 7px; border: 1px solid var(--border);
    background: var(--subtle); color: var(--text-2); font-size: 12px; line-height: 1.45;
  }
  .inline-banner.warn { border-color: var(--warn); color: var(--warn); background: var(--surface); }
  .launcher-head {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
  }
  .launcher-head h2 { margin: 0; font-size: 15px; font-weight: 600; }
  .launcher-form {
    display: flex; flex-wrap: wrap; gap: 8px; align-items: center;
    padding: 10px 12px; background: var(--surface); border: 1px solid var(--border); border-radius: 8px;
  }
  .launcher-form .mini-input { flex: 1 1 150px; min-width: 130px; padding: 6px 9px; }
  .launcher-grid { display: grid; gap: 8px; }
  .launcher-card {
    background: var(--surface); border: 1px solid var(--border); border-radius: 8px;
    padding: 10px 12px; display: grid; gap: 8px;
  }
  .launcher-card-top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
  .launcher-clusters { display: flex; flex-wrap: wrap; gap: 6px; }

  /* Alert strip (hidden when healthy) */
  .alert-bar {
    display: none; padding: 7px 10px; border-radius: 7px; font-size: 12px;
    border: 1px solid var(--warn); color: var(--warn); background: var(--surface);
  }
  .alert-bar.show {
    display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
  }
  .alert-actions { display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0; }

  /* Compact overview bar: 2 cols on PC, stacked on mobile */
  .overview-bar {
    display: grid; grid-template-columns: 1fr auto; gap: 8px; align-items: center;
    background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px;
  }
  @media (max-width: 720px) { .overview-bar { grid-template-columns: 1fr; } }
  .nodes-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .node-chip {
    display: inline-flex; align-items: center; gap: 6px; padding: 4px 8px;
    border-radius: 6px; border: 1px solid var(--border); background: var(--bg);
    font-size: 12px; cursor: pointer;
  }
  .node-chip:hover { border-color: var(--border-strong); background: var(--subtle); }
  .node-chip .mono { font-family: var(--mono); font-size: 11px; color: var(--text-3); }
  .stats-row { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
  .stat-btn {
    display: inline-flex; align-items: baseline; gap: 5px; padding: 4px 8px;
    border-radius: 6px; border: 1px solid transparent; background: transparent; font-size: 12px;
  }
  .stat-btn:hover { background: var(--subtle); border-color: var(--border); }
  .stat-btn .k { color: var(--text-3); font-size: 11.5px; }
  .stat-btn .v { font-family: var(--mono); font-weight: 600; font-size: 12px; color: var(--text); }

  /* Quick MCP copy strip */
  .mcp-bar {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 6px 10px;
  }
  .mcp-left { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; }
  .mcp-label { font-size: 11px; font-weight: 600; color: var(--text-3); text-transform: uppercase; letter-spacing: 0.04em; flex-shrink: 0; }
  .mcp-url { font-family: var(--mono); font-size: 12px; color: var(--text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .mcp-actions { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }

  /* Workspace panel */
  .panel { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; overflow: hidden; }
  .toolbar {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
    padding: 8px 10px; border-bottom: 1px solid var(--border);
  }
  .tabs { display: flex; align-items: center; gap: 2px; background: var(--subtle); padding: 2px; border-radius: 7px; }
  .tab {
    background: transparent; border: 0; border-radius: 5px; padding: 4px 9px;
    font-size: 12px; color: var(--text-2); font-weight: 500;
  }
  .tab:hover { color: var(--text); background: transparent; }
  .tab.active { background: var(--surface); color: var(--text); box-shadow: 0 1px 2px rgba(0,0,0,0.06); }
  .search {
    background: var(--bg); border: 1px solid var(--border); border-radius: 6px;
    padding: 5px 9px; font-size: 12px; width: 220px; outline: none;
  }
  .search:focus { border-color: var(--border-strong); }
  @media (max-width: 640px) {
    .toolbar { flex-direction: column; align-items: stretch; }
    .tabs { width: 100%; display: flex; flex-wrap: wrap; gap: 2px; }
    .tab { flex: 1 1 auto; text-align: center; padding: 5px 6px; font-size: 11px; }
    .search { width: 100%; }
  }
  .act-bar {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
    padding: 8px 12px; border-bottom: 1px solid var(--border); background: var(--bg);
  }
  .act-pills { display: flex; gap: 4px; }
  .act-pill { padding: 3px 8px; font-size: 11px; border-radius: 5px; }
  .act-pill.active { background: var(--inv-bg); color: var(--inv-fg); border-color: var(--inv-bg); }
  .sync-grid { display: grid; gap: 6px; }
  .sync-row {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px;
    padding: 7px 10px; border: 1px solid var(--border); border-radius: 7px; background: var(--bg); font-size: 12px;
  }
  .sync-err { color: var(--err); word-break: break-word; }
  .activity-bar {
    display: flex; flex-wrap: wrap; align-items: center; gap: 6px;
    padding: 8px 12px; border-bottom: 1px solid var(--border); background: var(--bg);
  }
  .filter-pill {
    padding: 3px 9px; font-size: 11px; border-radius: 999px;
    border: 1px solid var(--border); background: var(--surface); color: var(--text-2);
  }
  .filter-pill:hover { border-color: var(--border-strong); color: var(--text); }
  .filter-pill.active { background: var(--inv-bg); color: var(--inv-fg); border-color: var(--inv-bg); }
  .install-wrap { padding: 12px; display: grid; gap: 14px; min-width: 0; }
  .install-group { display: grid; gap: 8px; min-width: 0; }
  .install-group-title { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-3); }
  .install-card { padding: 10px 12px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); }
  .install-desc { font-size: 12px; color: var(--text-3); }
  .btn-danger { background: transparent; border-color: var(--err); color: var(--err); padding: 3px 8px; font-size: 11px; }
  .btn-danger:hover { background: var(--subtle); }

  /* Compact list rows */
  .list { display: grid; }
  .item {
    padding: 9px 12px; border-bottom: 1px solid var(--border); cursor: pointer;
    transition: background .1s ease;
  }
  .item:last-child { border-bottom: 0; }
  .item:hover { background: var(--hover); }
  .item-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .item-title-wrap { display: flex; align-items: center; gap: 7px; min-width: 0; flex: 1; }
  .item-title { font-weight: 500; font-size: 13px; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .item-right { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
  @media (max-width: 640px) {
    .item-top { flex-wrap: wrap; }
    .item-title { white-space: normal; line-height: 1.3; }
    .item-right { flex-wrap: wrap; }
  }
  .item-desc {
    font-size: 12px; color: var(--text-2); margin-top: 3px;
    display: -webkit-box; -webkit-line-clamp: 1; -webkit-box-orient: vertical; overflow: hidden;
  }
  @media (max-width: 640px) { .item-desc { -webkit-line-clamp: 2; } }
  .item-foot {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px;
    margin-top: 5px; font-size: 11px; color: var(--text-3);
  }
  .mono-meta { font-family: var(--mono); font-size: 11px; color: var(--text-3); }
  .tags { display: flex; flex-wrap: wrap; gap: 4px; }
  .tag {
    font-size: 10.5px; padding: 1px 6px; border-radius: 4px;
    background: var(--subtle); color: var(--text-2); border: 1px solid var(--border);
  }
  .status-btn { padding: 3px 8px; font-size: 11px; border-radius: 5px; font-weight: 500; }
  .status-btn-done { background: var(--done-bg); border-color: var(--done-border); color: var(--done-fg); }
  .status-btn-done:hover { background: var(--done-hover); border-color: var(--done-border); }
  .status-btn-reopen { background: transparent; border-color: var(--border); color: var(--text-3); }
  .status-btn-reopen:hover { background: var(--subtle); border-color: var(--border-strong); color: var(--text); }
  .empty { padding: 20px 12px; text-align: center; color: var(--text-3); font-size: 12px; }

  /* Install & Links view */
  .links-wrap { padding: 12px; display: grid; gap: 14px; min-width: 0; }
  .link-group { min-width: 0; }
  .link-group h3 { margin: 0 0 6px; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-3); }
  .link-rows { display: grid; gap: 6px; min-width: 0; }
  .link-rows > * { min-width: 0; }
  .link-row {
    display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0;
    padding: 7px 10px; border: 1px solid var(--border); border-radius: 7px; background: var(--bg);
  }
  .link-row button { flex-shrink: 0; white-space: nowrap; }
  .link-info { min-width: 0; flex: 1; overflow: hidden; }
  .link-name { font-size: 12px; font-weight: 500; color: var(--text); }
  .link-val { font-family: var(--mono); font-size: 11px; color: var(--text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  @media (max-width: 520px) {
    .link-row.stack-mobile { flex-direction: column; align-items: stretch; }
    .link-row.stack-mobile button { width: 100%; }
  }
  .enroll-box {
    margin-top: 6px; padding: 8px 10px; border-radius: 7px;
    border: 1px solid var(--border); background: var(--subtle);
    font-family: var(--mono); font-size: 11.5px; color: var(--text);
    word-break: break-all; white-space: pre-wrap; display: none;
  }
  .enroll-box.show { display: block; }

  /* Detail Modal (centered on PC, bottom sheet on mobile) */
  .modal-backdrop {
    position: fixed; inset: 0; z-index: 50; background: rgba(0,0,0,0.48);
    display: none; align-items: center; justify-content: center; padding: 16px;
  }
  .modal-backdrop.open { display: flex; }
  .modal {
    width: 100%; max-width: 660px; max-height: 85vh;
    background: var(--surface); border: 1px solid var(--border); border-radius: 10px;
    display: flex; flex-direction: column; overflow: hidden;
  }
  @media (max-width: 640px) {
    .modal-backdrop { align-items: flex-end; padding: 0; }
    .modal { max-width: 100%; max-height: 88vh; border-radius: 12px 12px 0 0; border-bottom: 0; }
    .modal-head { flex-wrap: wrap; }
    .modal-actions { flex-wrap: wrap; }
  }
  .modal-head {
    display: flex; align-items: flex-start; justify-content: space-between; gap: 10px;
    padding: 12px 14px; border-bottom: 1px solid var(--border);
  }
  .modal-title { margin: 0; font-size: 14px; font-weight: 600; line-height: 1.35; }
  .modal-sub { font-size: 11.5px; color: var(--text-3); font-family: var(--mono); margin-top: 3px; }
  .modal-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
  .modal-body { padding: 14px; overflow-y: auto; display: grid; gap: 12px; }
  .sec-label { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-3); margin-bottom: 4px; }
  .sec-text { font-size: 12.5px; color: var(--text); white-space: pre-wrap; word-break: break-word; }
  .sec-pre {
    margin: 0; padding: 10px; border-radius: 7px; border: 1px solid var(--border); background: var(--bg);
    font-family: var(--mono); font-size: 11.5px; line-height: 1.5; white-space: pre-wrap; word-break: break-word;
    overflow-x: auto; color: var(--text);
  }
  .sec-list { margin: 0; padding-left: 16px; display: grid; gap: 3px; font-size: 12.5px; color: var(--text); }
  .cp-list { display: grid; gap: 6px; }
  .cp-item { padding: 8px 10px; border-radius: 7px; border: 1px solid var(--border); background: var(--bg); }
  .cp-meta { font-family: var(--mono); font-size: 11px; color: var(--text-3); margin-bottom: 3px; }
  .file-pills { display: flex; flex-wrap: wrap; gap: 5px; margin-bottom: 6px; }
  .file-pill { font-family: var(--mono); font-size: 11px; padding: 3px 8px; }
  .file-pill.active { background: var(--inv-bg); color: var(--inv-fg); border-color: var(--inv-bg); }

  /* Minimal Toast */
  .toast {
    position: fixed; left: 50%; bottom: 16px; transform: translateX(-50%) translateY(12px);
    opacity: 0; pointer-events: none; transition: opacity .15s ease, transform .15s ease; z-index: 80;
    display: flex; align-items: center; gap: 10px; padding: 8px 12px; border-radius: 8px;
    background: var(--inv-bg); color: var(--inv-fg); font-size: 12px; max-width: calc(100vw - 24px);
  }
  .toast.show { opacity: 1; transform: translateX(-50%) translateY(0); pointer-events: auto; }
  .toast button { background: transparent; color: var(--inv-fg); border: 1px solid currentColor; padding: 2px 8px; font-size: 11px; opacity: 0.9; }

  /* Monochrome Confirm / Prompt Dialog (above detail modal) */
  .dialog-backdrop {
    position: fixed; inset: 0; z-index: 65; background: rgba(0,0,0,0.56);
    display: none; align-items: center; justify-content: center; padding: 16px;
  }
  .dialog-backdrop.open { display: flex; }
  .dialog-card {
    width: 100%; max-width: 420px; background: var(--surface); border: 1px solid var(--border);
    border-radius: 10px; overflow: hidden; display: flex; flex-direction: column;
  }
  .dialog-head { padding: 12px 14px 8px; }
  .dialog-title { margin: 0; font-size: 14px; font-weight: 600; color: var(--text); }
  .dialog-msg { margin: 6px 0 0; font-size: 12.5px; color: var(--text-2); line-height: 1.45; white-space: pre-wrap; }
  .dialog-input-wrap { padding: 4px 14px 10px; }
  .dialog-input {
    width: 100%; padding: 7px 10px; border-radius: 6px; border: 1px solid var(--border);
    background: var(--bg); color: var(--text); font-size: 13px; font-family: inherit;
  }
  .dialog-input:focus { outline: none; border-color: var(--text-2); }
  .dialog-foot {
    display: flex; justify-content: flex-end; gap: 8px; padding: 10px 14px;
    border-top: 1px solid var(--border); background: var(--subtle);
  }

  /* Command Palette (Cmd+K / /) */
  .cmd-trigger { display: inline-flex; align-items: center; gap: 6px; padding: 4px 8px; font-size: 12px; }
  .cmd-kbd {
    font-family: var(--mono); font-size: 10.5px; padding: 1px 4px; border-radius: 4px;
    border: 1px solid var(--border); color: var(--text-3); background: var(--bg);
  }
  .cmd-backdrop {
    position: fixed; inset: 0; z-index: 60; background: rgba(0,0,0,0.48);
    display: none; align-items: flex-start; justify-content: center; padding: 12vh 16px 16px;
  }
  .cmd-backdrop.open { display: flex; }
  .cmd-card {
    width: 100%; max-width: 560px; max-height: 70vh; background: var(--surface);
    border: 1px solid var(--border); border-radius: 10px; overflow: hidden;
    display: flex; flex-direction: column;
  }
  .cmd-head { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid var(--border); }
  .cmd-input {
    flex: 1; border: 0; background: transparent; color: var(--text); font-size: 13.5px;
    font-family: inherit; outline: none;
  }
  .cmd-list { overflow-y: auto; max-height: 52vh; padding: 6px; display: grid; gap: 2px; }
  .cmd-item {
    display: flex; align-items: center; justify-content: space-between; gap: 10px; width: 100%;
    text-align: left; padding: 7px 10px; border-radius: 6px; border: 1px solid transparent;
    background: transparent; color: var(--text); font-size: 12.5px; cursor: pointer;
  }
  .cmd-item:hover, .cmd-item.active { background: var(--subtle); border-color: var(--border); }
  .cmd-item-sub { font-size: 11px; color: var(--text-3); font-family: var(--mono); white-space: nowrap; }
  .cmd-foot {
    display: flex; align-items: center; justify-content: space-between; padding: 6px 12px;
    border-top: 1px solid var(--border); font-size: 11px; color: var(--text-3); background: var(--subtle);
  }
  .cockpit-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 6px; }
  .cockpit-stat { padding: 7px 9px; border-radius: 7px; border: 1px solid var(--border); background: var(--bg); }
  .cockpit-stat .k { font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-3); }
  .cockpit-stat .v { font-family: var(--mono); font-size: 12px; color: var(--text); margin-top: 2px; }

  /* Shared utility helpers (CSP nonce friendly, zero inline style attributes) */
  .no-underline { text-decoration: none; }
  .logout-form { margin: 0; }
  .modal-title-wrap { min-width: 0; flex: 1; }
  .is-hidden { display: none; }
  .brand-link { color: inherit; text-decoration: none; display: inline-flex; align-items: center; gap: 6px; }
  .brand-link:hover { opacity: 0.85; }
  .btn-link {
    display: inline-flex; align-items: center; gap: 5px; text-decoration: none;
    padding: 5px 10px; border-radius: 6px; border: 1px solid var(--border);
    background: transparent; color: var(--text-2); font-size: 12px; font-weight: 500;
  }
  .btn-link:hover { background: var(--subtle); color: var(--text); border-color: var(--border-strong); }
  .status-chip.static-chip { cursor: default; }
  .status-chip.static-chip:hover { background: var(--surface); border-color: var(--border); }

  /* Nomsod Mini surfaces (monochrome zinc palette, full-page switcher & containment bars) */
  .mini-strip {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
    padding: 8px 12px; margin-bottom: 10px;
    border: 1px solid var(--border); border-radius: 8px; background: var(--surface);
    font-size: 12px;
  }
  .mini-strip-left, .mini-strip-right, .mini-cluster-tabs {
    display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0;
  }
  .mini-crumb { color: var(--text-2); text-decoration: none; font-size: 12px; }
  .mini-crumb:hover { color: var(--text); text-decoration: underline; }
  .mini-crumb-sep { color: var(--text-3); font-size: 11px; }
  .mini-cluster-pill {
    display: inline-flex; align-items: center; gap: 5px;
    padding: 4px 9px; border-radius: 6px; border: 1px solid var(--border);
    background: var(--bg); color: var(--text-2); text-decoration: none;
    font-size: 12px; font-weight: 500;
  }
  .mini-cluster-pill:hover { background: var(--subtle); color: var(--text); border-color: var(--border-strong); }
  .mini-cluster-pill.active {
    background: var(--inv-bg); color: var(--inv-fg); border-color: var(--inv-bg);
  }
  .mini-badge {
    display: inline-flex; align-items: center; gap: 4px;
    padding: 2px 7px; border-radius: 999px; border: 1px solid var(--border);
    font-family: var(--mono); font-size: 10.5px; font-weight: 500;
    color: var(--text-2); background: var(--subtle);
  }
  .mini-badge-ok { color: var(--done-fg); background: var(--done-bg); border-color: var(--done-border); }
  .mini-badge-warn { color: var(--text); background: var(--subtle); border-style: dashed; border-color: var(--border-strong); }
  .mini-badge-revoked { color: var(--text-3); background: transparent; text-decoration: line-through; }
  .mini-tag-warn { border-style: dashed; border-color: var(--border-strong); color: var(--text); }
  .mini-tag-revoked { opacity: 0.65; text-decoration: line-through; }
  .mini-bar {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
    padding: 8px 12px; margin-bottom: 10px;
    border: 1px solid var(--border); border-radius: 8px; background: var(--subtle);
  }
  .mini-bar-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 12px; color: var(--text-2); }
  .mini-bar-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .mini-select, .mini-input {
    padding: 5px 8px; border-radius: 6px; border: 1px solid var(--border);
    background: var(--bg); color: var(--text); font-size: 12px; font-family: inherit;
  }
  .mini-input:focus, .mini-select:focus { outline: none; border-color: var(--text-2); }
  .mini-launcher-grid { display: grid; gap: 12px; }
  .mini-card {
    border: 1px solid var(--border); border-radius: 10px; background: var(--surface);
    padding: 14px; display: grid; gap: 10px;
  }
  .mini-card-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
  .mini-card-title { margin: 0; font-size: 14px; font-weight: 600; color: var(--text); }
  .mini-card-sub { font-size: 12px; color: var(--text-2); }
  .mini-form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 8px; align-items: end; }
  .mini-field { display: grid; gap: 4px; }
  .mini-field label { font-size: 11px; font-weight: 500; color: var(--text-2); }
  .mini-notice {
    padding: 8px 10px; border-radius: 7px; border: 1px dashed var(--border-strong);
    background: var(--subtle); font-size: 12px; color: var(--text-2); line-height: 1.45;
  }
  .mini-user-row {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;
    padding: 10px 12px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg);
  }
  .mini-user-info { display: grid; gap: 3px; min-width: 0; flex: 1; }
  .mini-user-title { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 13px; font-weight: 600; }
  .mini-user-meta { font-family: var(--mono); font-size: 11px; color: var(--text-3); word-break: break-all; }
  .mini-user-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .mini-mono { font-family: var(--mono); font-size: 11.5px; }
  .mini-audit-item {
    padding: 8px 10px; border: 1px solid var(--border); border-radius: 7px; background: var(--bg);
    display: grid; gap: 3px;
  }
  .mini-empty-panel {
    max-width: 520px; margin: 48px auto; text-align: center;
    padding: 28px 22px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface);
    display: grid; gap: 8px;
  }
  .mini-empty-panel h2 { margin: 0; font-size: 16px; font-weight: 600; }
  .mini-empty-panel p { margin: 0; font-size: 13px; color: var(--text-2); line-height: 1.5; }
`;

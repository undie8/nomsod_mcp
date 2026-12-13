export const DASHBOARD_CLIENT_ACTIVITY_AND_INSTALL_SCRIPT = `
function fmtBytes(n) {
  if (!n || n < 0) return "0 B";
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / (1024 * 1024)).toFixed(2) + " MB";
}

function baseName(p) {
  if (!p) return "-";
  const parts = String(p).split(/[\\\\\\\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : p;
}

function openBackupModal(b) {
  activeModalSessionId = null;
  const copyBtn = el("button", "", "Copy ID");
  copyBtn.type = "button";
  copyBtn.addEventListener("click", () => { void copyText(b.backupId, "backupId"); });
  const nodes = [];
  const meta = el("div");
  meta.appendChild(el("div", "sec-label", "Backup Info"));
  meta.appendChild(el("div", "sec-text",
    "Device: " + (b.displayName || b.deviceId) + "\\n" +
    "Reason: " + (b.reason || "-") + "\\n" +
    "Size: " + fmtBytes(b.bytes) + "\\n" +
    "Created: " + fmtTime(b.createdAtMs)
  ));
  nodes.push(meta);
  const pSec = el("div");
  pSec.appendChild(el("div", "sec-label", "Original Path"));
  pSec.appendChild(el("pre", "sec-pre", b.path || "-"));
  nodes.push(pSec);
  const idSec = el("div");
  idSec.appendChild(el("div", "sec-label", "Backup ID & SHA-256"));
  idSec.appendChild(el("pre", "sec-pre", "backupId: " + b.backupId + "\\nsha256:   " + (b.sha256 || "-")));
  nodes.push(idSec);
  openModal(baseName(b.path), (b.displayName || b.deviceId) + " · " + fmtBytes(b.bytes), [copyBtn], nodes);
}

async function loadBackups() {
  try {
    const res = await fetch(apiUrl("/backups"), { credentials: "same-origin" });
    if (res.status === 401) { location.reload(); return; }
    backupsData = await res.json();
    if (currentTab === "activity") renderList();
  } catch {
    showToast("Failed to load backups");
  }
}

async function loadActivity() {
  try {
    let qs = "?limit=60&errorsOnly=" + (activityMode === "errors" ? "1" : "0");
    if (activityReqId) qs += "&reqId=" + encodeURIComponent(activityReqId);
    const res = await fetch(apiUrl("/activity" + qs), { credentials: "same-origin" });
    if (res.status === 401) { location.reload(); return; }
    activityData = await res.json();
    if (currentTab === "activity") renderList();
  } catch {
    showToast("Failed to load activity");
  }
}

function renderActivityView(box) {
  const bar = el("div", "act-bar");
  const pills = el("div", "act-pills");
  const allBtn = el("button", "act-pill" + (activityMode === "all" ? " active" : ""), "All");
  allBtn.type = "button";
  allBtn.addEventListener("click", () => { activityMode = "all"; void loadActivity(); });
  const errBtn = el("button", "act-pill" + (activityMode === "errors" ? " active" : ""), "Errors");
  errBtn.type = "button";
  errBtn.addEventListener("click", () => { activityMode = "errors"; void loadActivity(); });
  const bkBtn = el("button", "act-pill" + (activityMode === "backups" ? " active" : ""), "Backups");
  bkBtn.type = "button";
  bkBtn.addEventListener("click", () => { activityMode = "backups"; void loadBackups(); });
  pills.appendChild(allBtn);
  pills.appendChild(errBtn);
  pills.appendChild(bkBtn);
  bar.appendChild(pills);

  if (activityMode === "backups") {
    const bks = (backupsData && backupsData.backups) || [];
    bar.appendChild(el("span", "mono-meta", bks.length + " recent backup(s)"));
    box.appendChild(bar);
    if (!backupsData) {
      box.appendChild(el("div", "empty", "Loading backups..."));
      return;
    }
    const q = document.getElementById("searchBox").value.trim().toLowerCase();
    const filtered = bks.filter(b =>
      !q ||
      (b.path || "").toLowerCase().includes(q) ||
      (b.displayName || "").toLowerCase().includes(q) ||
      (b.reason || "").toLowerCase().includes(q)
    );
    if (!filtered.length) {
      box.appendChild(el("div", "empty", "No recent file backups found."));
      return;
    }
    const list = el("div", "list");
    for (const b of filtered) {
      const row = el("div", "item");
      row.addEventListener("click", () => openBackupModal(b));
      const top = el("div", "item-top");
      top.appendChild(el("div", "item-title", baseName(b.path)));
      top.appendChild(el("span", "tag", b.reason || "backup"));
      row.appendChild(top);
      row.appendChild(el("div", "item-desc", b.path));
      const foot = el("div", "item-foot");
      foot.appendChild(el("span", "mono-meta", (b.displayName || b.deviceId) + " · " + fmtBytes(b.bytes) + " · " + fmtShortTime(b.createdAtMs)));
      row.appendChild(foot);
      list.appendChild(row);
    }
    box.appendChild(list);
    return;
  }

  const jobs = (activityData && activityData.jobs) || [];
  const runningJobs = [];
  for (const dj of jobs) {
    for (const j of dj.jobs || []) {
      if (j.status === "running") runningJobs.push({ device: dj.displayName, ...j });
    }
  }
  const reqWrap = el("div", "act-pills");
  const reqInput = el("input");
  reqInput.type = "text";
  reqInput.placeholder = "Filter reqId...";
  reqInput.value = activityReqId;
  reqInput.style.padding = "4px 8px";
  reqInput.style.borderRadius = "6px";
  reqInput.style.border = "1px solid var(--border)";
  reqInput.style.background = "var(--bg)";
  reqInput.style.color = "var(--text)";
  reqInput.style.fontSize = "12px";
  reqInput.style.width = "140px";
  reqInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      activityReqId = reqInput.value.trim();
      void loadActivity();
    }
  });
  reqWrap.appendChild(reqInput);
  const reqApplyBtn = el("button", "act-pill", "Trace");
  reqApplyBtn.type = "button";
  reqApplyBtn.addEventListener("click", () => {
    activityReqId = reqInput.value.trim();
    void loadActivity();
  });
  reqWrap.appendChild(reqApplyBtn);
  if (activityReqId) {
    const reqClearBtn = el("button", "act-pill", "Clear");
    reqClearBtn.type = "button";
    reqClearBtn.addEventListener("click", () => {
      activityReqId = "";
      void loadActivity();
    });
    reqWrap.appendChild(reqClearBtn);
  }
  bar.appendChild(reqWrap);
  bar.appendChild(el("span", "mono-meta", runningJobs.length + " running job(s)"));
  box.appendChild(bar);

  if (!activityData) {
    box.appendChild(el("div", "empty", "Loading activity..."));
    return;
  }

  const list = el("div", "list");
  for (const rj of runningJobs) {
    const row = el("div", "item");
    const top = el("div", "item-top");
    const tw = el("div", "item-title-wrap");
    tw.appendChild(el("span", "dot warn"));
    tw.appendChild(el("div", "item-title", "[JOB] " + (rj.command || rj.jobId || rj.id || "running")));
    top.appendChild(tw);
    top.appendChild(el("span", "mono-meta", rj.device + " · running"));
    row.appendChild(top);
    list.appendChild(row);
  }

  const q = document.getElementById("searchBox").value.trim().toLowerCase();
  const entries = (activityData.entries || []).filter(e =>
    !q ||
    (e.tool || "").toLowerCase().includes(q) ||
    (e.deviceName || e.deviceId || "").toLowerCase().includes(q) ||
    (e.error || "").toLowerCase().includes(q) ||
    (e.reqId || "").toLowerCase().includes(q)
  );
  if (!runningJobs.length && !entries.length) {
    box.appendChild(el("div", "empty", activityReqId ? "No activity matching reqId " + activityReqId + "." : (activityMode === "errors" ? "No recent errors." : "No recent tool activity recorded on this node.")));
    return;
  }
  for (const e of entries) {
    const row = el("div", "item");
    row.addEventListener("click", () => openAuditModal(e));
    const top = el("div", "item-top");
    const tw = el("div", "item-title-wrap");
    tw.appendChild(el("span", "dot " + (e.ok ? "ok" : "err")));
    tw.appendChild(el("div", "item-title", e.tool));
    top.appendChild(tw);
    top.appendChild(el("span", "mono-meta", (e.durationMs || 0) + "ms"));
    row.appendChild(top);
    if (e.error) row.appendChild(el("div", "item-desc", e.error));
    const foot = el("div", "item-foot");
    foot.appendChild(el("span", "mono-meta", (e.deviceName || "cluster") + " · " + fmtShortTime(Date.parse(e.ts))));
    if (e.reqId) {
      const reqBtn = el("button", "tag", "req:" + String(e.reqId).slice(0, 12));
      reqBtn.type = "button";
      reqBtn.title = "Filter by reqId " + e.reqId;
      reqBtn.style.cursor = "pointer";
      reqBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        activityReqId = String(e.reqId);
        void loadActivity();
      });
      foot.appendChild(reqBtn);
    }
    row.appendChild(foot);
    list.appendChild(row);
  }
  box.appendChild(list);
}

async function generateInstallCommand(platform, boxEl, btnEl) {
  btnEl.disabled = true;
  const prevLabel = btnEl.textContent;
  btnEl.textContent = "Generating...";
  try {
    const res = await fetch(apiUrl("/enroll"), {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ platform })
    });
    if (res.status === 401) { location.reload(); return; }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok || !data.command) {
      showToast("Failed: " + (data.error || res.status));
      return;
    }
    lastEnroll[platform] = data.command;
    boxEl.textContent = data.command;
    boxEl.classList.add("show");
    await copyText(data.command, (platform === "macos" ? "macOS" : "Windows") + " install command (10m)");
  } catch {
    showToast("Network error");
  } finally {
    btnEl.disabled = false;
    btnEl.textContent = prevLabel;
  }
}

async function generateMiniEnrollToken(labelVal, btnEl) {
  if (!BOOT.capabilities.canEnrollDevice) return;
  const prevLabel = btnEl.textContent;
  btnEl.disabled = true;
  btnEl.textContent = "Generating...";
  try {
    const trimmed = (labelVal || "").trim();
    const res = await fetch(apiUrl("/enroll"), {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify(trimmed ? { label: trimmed } : {})
    });
    if (res.status === 401) { location.reload(); return; }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok || !data.token) {
      showToast("Enroll token failed: " + (data.error || res.status));
      return;
    }
    lastMiniEnroll = data;
    showToast("Single-use enrollment token issued (10m)");
    renderList();
  } catch {
    showToast("Network error");
  } finally {
    btnEl.disabled = false;
    btnEl.textContent = prevLabel;
  }
}

async function triggerClusterExport(btnEl) {
  if (!BOOT.capabilities.canExportCluster) return;
  const prevLabel = btnEl ? btnEl.textContent : "";
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = "Preparing...";
  }
  try {
    const res = await fetch(apiUrl("/export"), {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: "{}"
    });
    if (res.status === 401) { location.reload(); return; }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok || !data.ticketId || !isSafeRelativeApiPath(data.downloadPath)) {
      showToast("Export failed: " + (data.error || res.status));
      return;
    }
    const form = document.createElement("form");
    form.method = "POST";
    form.action = data.downloadPath;
    form.enctype = "application/x-www-form-urlencoded";
    form.style.display = "none";
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = "ticketId";
    input.value = String(data.ticketId);
    form.appendChild(input);
    document.body.appendChild(form);
    form.submit();
    form.remove();
    showToast("Starting archive download (" + (data.filename || "export.tar.gz") + ")");
  } catch {
    showToast("Network error");
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = prevLabel;
    }
  }
}

function makeLinkRow(name, value, copyLabel, extraAction) {
  const row = el("div", "link-row");
  const info = el("div", "link-info");
  info.appendChild(el("div", "link-name", name));
  info.appendChild(el("div", "link-val", value));
  row.appendChild(info);
  const actions = el("div");
  actions.style.display = "flex";
  actions.style.gap = "6px";
  actions.style.flexShrink = "0";
  if (extraAction) actions.appendChild(extraAction);
  const btn = el("button", "", "Copy");
  btn.type = "button";
  btn.addEventListener("click", () => { void copyText(value, copyLabel || name); });
  actions.appendChild(btn);
  row.appendChild(actions);
  return row;
}

async function generateSupportLink(labelVal, modeVal, btnEl) {
  if (!BOOT.capabilities.showSupportGuests) return;
  const prevLabel = btnEl.textContent;
  btnEl.disabled = true;
  btnEl.textContent = "Generating...";
  try {
    const body = { label: (labelVal || "").trim() || undefined };
    if (modeVal === "temp60") {
      body.persistent = false;
      body.ttlMinutes = 60;
    } else if (modeVal === "temp240") {
      body.persistent = false;
      body.ttlMinutes = 240;
    } else {
      body.persistent = true;
      body.ttlMinutes = null;
    }
    const res = await fetch(apiUrl("/support/create"), {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify(body)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.cmdUrl) {
      showToast("Failed: " + (data.error || res.status));
      return;
    }
    lastSupportInvite = data;
    showToast("Support link generated (valid 15m)");
    void loadOverview();
    renderList();
  } catch {
    showToast("Network error");
  } finally {
    btnEl.disabled = false;
    btnEl.textContent = prevLabel;
  }
}

async function renameSupportSessionUi(sessionId, currentLabel, btnEl) {
  if (!BOOT.capabilities.showSupportGuests) return;
  const next = await showPromptDialog({
    title: "Rename Support Device",
    message: "Enter a new display name for this support device.",
    defaultValue: currentLabel || "",
    placeholder: "Device display name",
    confirmLabel: "Rename"
  });
  if (next === null) return;
  const trimmed = next.trim();
  if (!trimmed) {
    showToast("Name cannot be empty");
    return;
  }
  const prev = btnEl ? btnEl.textContent : "";
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = "Saving...";
  }
  try {
    const res = await fetch(apiUrl("/support/rename"), {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ sessionIdOrDeviceId: sessionId, label: trimmed })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      showToast("Failed: " + (data.error || res.status));
      return;
    }
    if (lastSupportInvite && lastSupportInvite.sessionId === sessionId) {
      lastSupportInvite.label = data.label || trimmed;
    }
    showToast("Renamed to " + (data.label || trimmed));
    void loadOverview();
  } catch {
    showToast("Network error");
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = prev;
    }
  }
}

async function revokeSupportSession(sessionId, btnEl) {
  if (!BOOT.capabilities.showSupportGuests) return;
  const prev = btnEl ? btnEl.textContent : "";
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = "Ending...";
  }
  try {
    const res = await fetch(apiUrl("/support/revoke"), {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ sessionIdOrDeviceId: sessionId })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      showToast("Failed: " + (data.error || res.status));
      return;
    }
    if (lastSupportInvite && lastSupportInvite.sessionId === sessionId) {
      lastSupportInvite = null;
    }
    showToast("Support session ended");
    void loadOverview();
  } catch {
    showToast("Network error");
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = prev;
    }
  }
}

function openSshKeyCmdModal(title) {
  if (!BOOT.capabilities.showSshTargets) return;
  const cmds = (lastSshRegistered && lastSshRegistered.setupCommands) || (lastData && lastData.sshSetupCommands);
  if (!cmds) {
    showToast("No SSH key setup commands available");
    return;
  }
  const nodes = [];
  const wrap = el("div", "link-rows");
  wrap.appendChild(makeLinkRow("POSIX One-Liner (Linux / macOS / NAS)", cmds.posix, "POSIX SSH Command"));
  wrap.appendChild(makeLinkRow("Windows Admin PowerShell One-Liner (OpenSSH + Firewall + Keys)", cmds.windowsAdmin, "Windows Admin SSH Command"));
  if (cmds.windowsUser) {
    wrap.appendChild(makeLinkRow("Windows Standard User One-Liner (~/.ssh/authorized_keys)", cmds.windowsUser, "Windows User SSH Command"));
  }
  nodes.push(wrap);
  openModal("SSH Key Setup", title || "Authorize Cluster Keys", [], nodes);
}

async function saveSshTargetUi(btnEl) {
  if (!BOOT.capabilities.showSshTargets) return;
  const label = (sshFormState.label || "").trim();
  const host = (sshFormState.host || "").trim();
  const username = (sshFormState.username || "").trim();
  const port = Number(sshFormState.port || 22) || 22;
  const platform = sshFormState.platform || "linux";
  const viaNode = (sshFormState.viaNode || "").trim() || undefined;
  if (!label || !host || !username) {
    showToast("Please fill Label, Host, and SSH User");
    return;
  }
  const prev = btnEl ? btnEl.textContent : "";
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = "Saving...";
  }
  try {
    const res = await fetch(apiUrl("/ssh-targets"), {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ label, host, username, port, platform, viaNode })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      showToast("Failed: " + (data.error || res.status));
      return;
    }
    lastSshRegistered = data;
    showToast("Registered " + (data.target && data.target.deviceId ? data.target.deviceId : label));
    void loadOverview();
  } catch {
    showToast("Network error");
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = prev;
    }
  }
}

async function testSshTargetUi(idOrDeviceId, btnEl) {
  if (!BOOT.capabilities.showSshTargets) return;
  const prev = btnEl ? btnEl.textContent : "";
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = "Testing...";
  }
  try {
    const res = await fetch(apiUrl("/ssh-targets/test"), {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ idOrDeviceId })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) {
      showToast("SSH OK (" + (data.latencyMs || 0) + "ms via " + (data.viaNode || "hub") + ")");
    } else {
      showToast("SSH failed: " + (data.error || res.status));
    }
    void loadOverview();
  } catch {
    showToast("Network error");
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = prev;
    }
  }
}

async function syncSshTargetKeysUi(idOrDeviceId, btnEl, force) {
  if (!BOOT.capabilities.showSshTargets) return;
  const prev = btnEl ? btnEl.textContent : "";
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = "Syncing...";
  }
  try {
    const res = await fetch(apiUrl("/ssh-targets/sync-keys"), {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ idOrDeviceId: idOrDeviceId || undefined, force: Boolean(force) })
    });
    if (res.status === 401) { location.reload(); return; }
    const data = await res.json().catch(() => ({}));
    if (res.ok && data && typeof data.synced === "number") {
      if (data.failed > 0) {
        const firstErr = Array.isArray(data.results) ? (data.results.find(r => !r.ok) || {}).error : "";
        showToast("Key sync: " + data.synced + " ok, " + data.failed + " failed" + (firstErr ? " (" + firstErr + ")" : ""));
      } else {
        showToast("Cluster keys synced (" + data.activeKeyCount + " keys · " + data.synced + " updated, " + data.skipped + " up-to-date)");
      }
    } else {
      showToast("Key sync failed: " + ((data && data.error) || res.status));
    }
    await loadOverview();
  } catch {
    showToast("Network error");
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = prev;
    }
  }
}

async function deleteSshTargetUi(idOrDeviceId, displayName, btnEl) {
  if (!BOOT.capabilities.showSshTargets) return;
  const confirmed = await showConfirmDialog({
    title: "Remove SSH Target",
    message: "Remove SSH target " + (displayName || idOrDeviceId) + "?",
    confirmLabel: "Remove"
  });
  if (!confirmed) return;
  const prev = btnEl ? btnEl.textContent : "";
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = "Removing...";
  }
  try {
    const res = await fetch(apiUrl("/ssh-targets/delete"), {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ idOrDeviceId })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      showToast("Failed: " + (data.error || res.status));
      return;
    }
    if (lastSshRegistered && lastSshRegistered.target && (lastSshRegistered.target.id === idOrDeviceId || lastSshRegistered.target.deviceId === idOrDeviceId)) {
      lastSshRegistered = null;
    }
    showToast("Removed SSH target");
    void loadOverview();
  } catch {
    showToast("Network error");
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = prev;
    }
  }
}

function renderMiniInstallView(box) {
  const miniBase = (BOOT.miniPublicBaseUrl || "").replace(/\\/+$/, "");
  const mcpUrl = getMcpEndpointUrl();
  const wrap = el("div", "links-wrap");

  if (miniBase) {
    const g0 = el("div", "link-group");
    g0.appendChild(el("h3", "", "Quick Desktop Install (Sign in with Google)"));
    const r0 = el("div", "link-rows");
    const openDl = el("a", "btn-primary", "Open");
    openDl.href = miniBase + "/download";
    openDl.target = "_blank";
    openDl.rel = "noopener noreferrer";
    openDl.style.textDecoration = "none";
    openDl.style.display = "inline-flex";
    openDl.style.alignItems = "center";
    openDl.style.padding = "5px 10px";
    openDl.style.borderRadius = "7px";
    openDl.style.fontSize = "12px";
    r0.appendChild(makeLinkRow("Download Page (Windows & macOS)", miniBase + "/download", "Download Page URL", openDl));
    r0.appendChild(makeLinkRow("Windows One-Click Setup (.cmd)", miniBase + "/install/NomsodMiniSetup.cmd", "Windows Setup URL"));
    r0.appendChild(makeLinkRow("macOS One-Click Setup (.command)", miniBase + "/install/NomsodMiniSetup.command", "macOS Setup URL"));
    g0.appendChild(r0);
    wrap.appendChild(g0);
  }

  const g1 = el("div", "link-group");
  g1.appendChild(el("h3", "", "MCP Connection (for Gemini)"));
  const r1 = el("div", "link-rows");
  if (mcpUrl) {
    r1.appendChild(makeLinkRow("Workspace MCP Endpoint", mcpUrl, "Workspace MCP URL"));
  }
  if (miniBase) {
    r1.appendChild(makeLinkRow("Default Workspace Shortcut", miniBase + "/mcp", "Default MCP URL"));
  }
  g1.appendChild(r1);
  wrap.appendChild(g1);

  if (BOOT.capabilities.canEnrollDevice) {
    const g2 = el("div", "link-group");
    g2.appendChild(el("h3", "", "Headless / Linux Enroll (Single-Use 10-Min Token)"));
    const r2 = el("div", "link-rows");
    if (!BOOT.agentDownloadReady) {
      r2.appendChild(el(
        "div",
        "inline-banner warn",
        "Agent download bundle is build-pending (agentDownloadReady: false). Release checksums and installer packages will appear automatically once published."
      ));
    }
    const formRow = el("div", "link-row stack-mobile");
    formRow.style.gap = "8px";
    formRow.style.flexWrap = "wrap";
    const labelInput = el("input", "mini-input");
    labelInput.type = "text";
    labelInput.placeholder = "Optional device label (e.g. Office Laptop)";
    labelInput.value = lastMiniEnrollLabel;
    labelInput.style.flex = "1 1 200px";
    labelInput.addEventListener("input", () => { lastMiniEnrollLabel = labelInput.value; });
    const genBtn = el("button", "btn-primary", "Generate Enroll Token");
    genBtn.type = "button";
    genBtn.addEventListener("click", () => { void generateMiniEnrollToken(labelInput.value, genBtn); });
    formRow.appendChild(labelInput);
    formRow.appendChild(genBtn);
    r2.appendChild(formRow);

    if (lastMiniEnroll) {
      const e = lastMiniEnroll;
      const base = String(e.miniPublicBaseUrl || miniBase || "").replace(/\\/+$/, "");
      const urls = e.installUrls && typeof e.installUrls === "object" ? e.installUrls : {};
      const winUrl = urls.windows || (base ? base + "/install/windows.ps1" : "");
      const unixUrl = urls.unix || (base ? base + "/install/unix.sh" : "");
      const bundleUrl = urls.bundle || e.downloadUrl || (base ? base + "/install/agent-bundle.tgz" : "");
      const manifestUrl = urls.manifest || e.manifestUrl || (base ? base + "/install/manifest.json" : "");
      const bundleSha = e.agentBundleSha256 || e.sha256 || "";
      const tokenVal = String(e.token || e.enrollToken || "");
      const psEscToken = tokenVal.replace(/'/g, "''");
      const shEscToken = tokenVal.split("'").join("'\\x22'\\x22'");
      const psCmd =
        "$f = Join-Path $env:TEMP 'install-nomsod-mini.ps1'; " +
        "Invoke-WebRequest -UseBasicParsing -Uri '" + winUrl + "' -OutFile $f; " +
        "$env:NOMSOD_MINI_ENROLL_TOKEN='" + psEscToken + "'; " +
        "try { & powershell -NoProfile -ExecutionPolicy Bypass -File $f } " +
        "finally { Remove-Item -Force -ErrorAction SilentlyContinue $f; Remove-Item Env:NOMSOD_MINI_ENROLL_TOKEN -ErrorAction SilentlyContinue }";
      const posixCmd =
        'f="$(mktemp)"; curl -fsSL ' + "'" + unixUrl + "' " +
        '-o "$f" && NOMSOD_MINI_ENROLL_TOKEN=' + "'" + shEscToken + "' " +
        'sh "$f"; rc=$?; rm -f "$f"; (exit $rc)';
      r2.appendChild(makeLinkRow("Enrollment Token (expires " + fmtTime(e.expiresAtMs) + ")", tokenVal, "Enroll Token"));
      r2.appendChild(makeLinkRow("Agent WebSocket Endpoint (Node >= " + (e.nodeMinVersion || "22") + ", min agent v" + (e.minAgentVersion || "-") + ")", e.wsUrl, "WebSocket URL"));
      if (e.agentDownloadReady && bundleSha && winUrl && unixUrl) {
        r2.appendChild(makeLinkRow("Windows PowerShell (verifies SHA-256 automatically)", psCmd, "PowerShell install command"));
        r2.appendChild(makeLinkRow("macOS / Linux sh (verifies SHA-256 automatically)", posixCmd, "Shell install command"));
        r2.appendChild(makeLinkRow("Bundle SHA-256 (" + (e.agentVersion || "latest") + ")", bundleSha, "SHA-256"));
      } else {
        const pendingBox = el("div", "enroll-box show", "Package URL (pending publish): " + (bundleUrl || "unavailable") + "\\nManifest: " + (manifestUrl || "unavailable") + "\\nBootstrap token issued for " + e.clusterId + " — pass via NOMSOD_MINI_ENROLL_TOKEN env var.");
        r2.appendChild(pendingBox);
      }
    }
    g2.appendChild(r2);
    wrap.appendChild(g2);
  }

  if (BOOT.capabilities.canExportCluster) {
    const g3 = el("div", "link-group");
    g3.appendChild(el("h3", "", "Workspace Archive Export"));
    const r3 = el("div", "link-rows");
    const row = el("div", "link-row stack-mobile");
    const info = el("div", "link-info");
    info.appendChild(el("div", "link-name", "Streaming .tar.gz Backup with SHA-256 Manifest"));
    info.appendChild(el("div", "link-val", "Excludes secrets, device/OAuth tokens, and scrubs relay headers automatically."));
    row.appendChild(info);
    const expBtn = el("button", "btn-primary", "Download .tar.gz");
    expBtn.type = "button";
    expBtn.addEventListener("click", () => { void triggerClusterExport(expBtn); });
    row.appendChild(expBtn);
    r3.appendChild(row);
    g3.appendChild(r3);
    wrap.appendChild(g3);
  }

  box.appendChild(wrap);
}

function renderInstallView(box) {
  if (BOOT.installMode === "mini") {
    renderMiniInstallView(box);
    return;
  }
  const base = (lastData && lastData.publicBaseUrl) || location.origin;
  const wrap = el("div", "links-wrap");

  const g1 = el("div", "link-group");
  g1.appendChild(el("h3", "", "MCP Connection"));
  const r1 = el("div", "link-rows");
  r1.appendChild(makeLinkRow("Streamable HTTP MCP Endpoint", base + "/mcp", "MCP URL"));
  r1.appendChild(makeLinkRow("Cluster Dashboard URL", base + "/", "Dashboard URL"));
  g1.appendChild(r1);
  wrap.appendChild(g1);

  if (BOOT.capabilities.showSupportGuests && lastData && lastData.supportEnabled) {
    const gs = el("div", "link-group");
    gs.appendChild(el("h3", "", "Remote Support Mode (Windows Guest PC)"));
    const rs = el("div", "link-rows");

    const formRow = el("div", "link-row stack-mobile");
    formRow.style.gap = "8px";
    formRow.style.flexWrap = "wrap";

    const labelInput = el("input");
    labelInput.type = "text";
    labelInput.placeholder = "Device label (e.g. เครื่องงานธุรการ)";
    labelInput.value = lastSupportLabel;
    labelInput.style.flex = "1 1 180px";
    labelInput.style.minWidth = "160px";
    labelInput.style.padding = "7px 10px";
    labelInput.style.borderRadius = "7px";
    labelInput.style.border = "1px solid var(--border)";
    labelInput.style.background = "var(--bg)";
    labelInput.style.color = "var(--text)";
    labelInput.style.fontSize = "12.5px";
    labelInput.addEventListener("input", () => { lastSupportLabel = labelInput.value; });

    const modeSelect = el("select");
    modeSelect.style.padding = "7px 10px";
    modeSelect.style.borderRadius = "7px";
    modeSelect.style.border = "1px solid var(--border)";
    modeSelect.style.background = "var(--bg)";
    modeSelect.style.color = "var(--text)";
    modeSelect.style.fontSize = "12.5px";
    for (const [val, txt] of [
      ["permanent", "Permanent (ถาวร)"],
      ["temp60", "Temporary (60 min)"],
      ["temp240", "Temporary (4 hours)"]
    ]) {
      const opt = el("option", "", txt);
      opt.value = val;
      if (val === lastSupportMode) opt.selected = true;
      modeSelect.appendChild(opt);
    }
    modeSelect.addEventListener("change", () => { lastSupportMode = modeSelect.value; });

    const genBtn = el("button", "btn-primary", "Generate Support Link");
    genBtn.type = "button";
    genBtn.addEventListener("click", () => {
      void generateSupportLink(labelInput.value, modeSelect.value, genBtn);
    });

    formRow.appendChild(labelInput);
    formRow.appendChild(modeSelect);
    formRow.appendChild(genBtn);
    rs.appendChild(formRow);

    if (lastSupportInvite) {
      const dlLink = el("a", "btn-primary", "Download .cmd");
      dlLink.href = lastSupportInvite.cmdUrl;
      dlLink.setAttribute("download", "NomsodSupport.cmd");
      dlLink.style.textDecoration = "none";
      dlLink.style.display = "inline-flex";
      dlLink.style.alignItems = "center";
      dlLink.style.padding = "5px 10px";
      dlLink.style.borderRadius = "7px";
      dlLink.style.fontSize = "12px";

      const titleLabel = lastSupportInvite.label ? " (" + lastSupportInvite.label + ")" : "";
      const modeTag = lastSupportInvite.persistent ? "Permanent" : "Temporary";
      rs.appendChild(makeLinkRow(
        "Download Link — NomsodSupport.cmd" + titleLabel + " [" + modeTag + "]",
        lastSupportInvite.cmdUrl,
        "NomsodSupport.cmd URL",
        dlLink
      ));
      rs.appendChild(makeLinkRow(
        "PowerShell One-Liner" + titleLabel,
        lastSupportInvite.oneLiner,
        "PowerShell One-Liner"
      ));
    }

    const activeSessions = (lastData.supportSessions || []).filter(s => s.status !== "revoked");
    if (activeSessions.length > 0) {
      for (const s of activeSessions) {
        const sRow = el("div", "link-row");
        const sInfo = el("div", "link-info");
        const statusLabel = s.online ? "ONLINE" : String(s.status || "pending").toUpperCase();
        const modeLabel = s.persistent ? "Permanent" : "Temporary";
        sInfo.appendChild(el("div", "link-name", (s.label || s.deviceId) + " — " + statusLabel + " (" + modeLabel + ")"));
        sInfo.appendChild(el("div", "link-val", s.deviceId + (s.expiresAt ? " • expires " + s.expiresAt : " • no expiry")));
        sRow.appendChild(sInfo);
        const sActions = el("div");
        sActions.style.display = "flex";
        sActions.style.gap = "6px";
        sActions.style.flexShrink = "0";
        const renBtn = el("button", "", "Rename");
        renBtn.type = "button";
        renBtn.addEventListener("click", () => { void renameSupportSessionUi(s.sessionId, s.label || "", renBtn); });
        sActions.appendChild(renBtn);
        const endBtn = el("button", "", "End Support");
        endBtn.type = "button";
        endBtn.addEventListener("click", () => { void revokeSupportSession(s.sessionId, endBtn); });
        sActions.appendChild(endBtn);
        sRow.appendChild(sActions);
        rs.appendChild(sRow);
      }
    }

    gs.appendChild(rs);
    wrap.appendChild(gs);
  }

  if (BOOT.capabilities.showSshTargets && lastData && lastData.sshTargetsEnabled) {
    const gssh = el("div", "link-group");
    gssh.appendChild(el("h3", "", "Add SSH Target (Linux / NAS / Windows — No Agent)"));
    const rssh = el("div", "link-rows");

    const mkIn = (placeholder, key, width) => {
      const inp = el("input");
      inp.type = "text";
      inp.placeholder = placeholder;
      inp.value = sshFormState[key] || "";
      inp.style.flex = width || "1 1 130px";
      inp.style.minWidth = "90px";
      inp.style.padding = "7px 10px";
      inp.style.borderRadius = "7px";
      inp.style.border = "1px solid var(--border)";
      inp.style.background = "var(--bg)";
      inp.style.color = "var(--text)";
      inp.style.fontSize = "12.5px";
      inp.addEventListener("input", () => { sshFormState[key] = inp.value; });
      return inp;
    };

    const fRow = el("div", "link-row stack-mobile");
    fRow.style.gap = "8px";
    fRow.style.flexWrap = "wrap";

    const inLabel = mkIn("Label (e.g. NAS-KKSM)", "label", "1 1 140px");
    const inHost = mkIn("Host / IP (e.g. 192.168.1.96)", "host", "1 1 150px");
    const inUser = mkIn("SSH User (e.g. office)", "username", "1 1 120px");
    const inPort = mkIn("Port (22)", "port", "0 1 70px");

    const platSel = el("select");
    platSel.style.padding = "7px 10px";
    platSel.style.borderRadius = "7px";
    platSel.style.border = "1px solid var(--border)";
    platSel.style.background = "var(--bg)";
    platSel.style.color = "var(--text)";
    platSel.style.fontSize = "12.5px";
    for (const [val, txt] of [["linux", "Linux / NAS"], ["windows", "Windows (OpenSSH)"], ["macos", "macOS"]]) {
      const opt = el("option", "", txt);
      opt.value = val;
      if (val === sshFormState.platform) opt.selected = true;
      platSel.appendChild(opt);
    }
    platSel.addEventListener("change", () => { sshFormState.platform = platSel.value; });

    const inVia = mkIn("Via Node (optional, e.g. Undie)", "viaNode", "1 1 140px");

    const regBtn = el("button", "btn-primary", "Register & Get Key Command");
    regBtn.type = "button";
    regBtn.addEventListener("click", () => { void saveSshTargetUi(regBtn); });

    fRow.appendChild(inLabel);
    fRow.appendChild(inHost);
    fRow.appendChild(inUser);
    fRow.appendChild(inPort);
    fRow.appendChild(platSel);
    fRow.appendChild(inVia);
    fRow.appendChild(regBtn);
    rssh.appendChild(fRow);

    const cmds = (lastSshRegistered && lastSshRegistered.setupCommands) || (lastData && lastData.sshSetupCommands);
    if (cmds) {
      const targetTag = lastSshRegistered && lastSshRegistered.target
        ? " — " + lastSshRegistered.target.label + " (" + lastSshRegistered.target.deviceId + ")"
        : "";
      let testBtn = null;
      if (lastSshRegistered && lastSshRegistered.target) {
        testBtn = el("button", "btn-primary", "Test SSH");
        testBtn.type = "button";
        testBtn.addEventListener("click", () => { void testSshTargetUi(lastSshRegistered.target.id, testBtn); });
      }
      rssh.appendChild(makeLinkRow("POSIX One-Liner (Linux / macOS / NAS)" + targetTag, cmds.posix, "POSIX SSH Key Command", testBtn));
      const syncAllBtn = el("button", "status-btn", "Sync Cluster Keys");
      syncAllBtn.type = "button";
      syncAllBtn.addEventListener("click", () => { void syncSshTargetKeysUi(null, syncAllBtn, true); });
      rssh.appendChild(makeLinkRow("Windows Admin PowerShell One-Liner (installs OpenSSH + Firewall + Keys)", cmds.windowsAdmin, "Windows Admin SSH Command", syncAllBtn));
    }

    gssh.appendChild(rssh);
    wrap.appendChild(gssh);
  }

  if (lastData && lastData.installEnabled) {
    const g2 = el("div", "link-group");
    g2.appendChild(el("h3", "", "Add New Computer (10-Min Tokenized Install)"));
    const r2 = el("div", "link-rows");
    for (const [plat, title, desc] of [
      ["windows", "Windows (PowerShell)", "Generates a 10-minute invite command for PowerShell"],
      ["macos", "macOS (Terminal)", "Generates a 10-minute invite command for zsh / sh"]
    ]) {
      const container = el("div");
      const row = el("div", "link-row stack-mobile");
      const info = el("div", "link-info");
      info.appendChild(el("div", "link-name", title));
      info.appendChild(el("div", "link-val", desc));
      row.appendChild(info);
      const out = el("div", "enroll-box" + (lastEnroll[plat] ? " show" : ""), lastEnroll[plat] || "");
      const btn = el("button", "btn-primary", "Generate & Copy");
      btn.type = "button";
      btn.addEventListener("click", () => { void generateInstallCommand(plat, out, btn); });
      row.appendChild(btn);
      container.appendChild(row);
      container.appendChild(out);
      r2.appendChild(container);
    }
    g2.appendChild(r2);
    wrap.appendChild(g2);
  }

  const g3 = el("div", "link-group");
  g3.appendChild(el("h3", "", "Direct Install Scripts & Release Feeds"));
  const r3 = el("div", "link-rows");
  r3.appendChild(makeLinkRow("Windows Installer Script", base + "/install/windows.ps1", "Windows script URL"));
  r3.appendChild(makeLinkRow("macOS Installer Script", base + "/install/macos.sh", "macOS script URL"));
  r3.appendChild(makeLinkRow("Windows Latest Release JSON", base + "/releases/latest/windows.json", "Windows feed URL"));
  r3.appendChild(makeLinkRow("Support Windows Latest Release JSON", base + "/releases/latest/support-windows.json", "Support Windows feed URL"));
  r3.appendChild(makeLinkRow("macOS Latest Release JSON", base + "/releases/latest/macos.json", "macOS feed URL"));
  g3.appendChild(r3);
  wrap.appendChild(g3);

  box.appendChild(wrap);
}

`;

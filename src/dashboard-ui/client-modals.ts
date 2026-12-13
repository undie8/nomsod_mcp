export const DASHBOARD_CLIENT_MODALS_SCRIPT = `
async function setSessionStatus(sessionId, title, nextStatus, isUndo) {
  if (busySessions.has(sessionId)) return;
  busySessions.add(sessionId);
  renderList();
  try {
    const res = await fetch(apiUrl("/session/status"), {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ sessionId, status: nextStatus })
    });
    if (res.status === 401) { location.reload(); return; }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) {
      showToast("Error: " + (body.error || res.status));
      return;
    }
    await loadOverview();
    if (activeModalSessionId === sessionId) {
      void openSessionModal(sessionId);
    }
    const shortTitle = title.length > 32 ? title.slice(0, 32) + "..." : title;
    const prevStatus = nextStatus === "done" ? "active" : "done";
    showToast(
      (nextStatus === "done" ? "Done: " : "Active: ") + shortTitle,
      isUndo ? undefined : () => { void setSessionStatus(sessionId, title, prevStatus, true); }
    );
  } catch {
    showToast("Network error");
  } finally {
    busySessions.delete(sessionId);
    renderList();
  }
}

async function openSessionModal(sessionId) {
  activeModalSessionId = sessionId;
  openModal("Loading...", sessionId, [], [el("div", "empty", "Loading session...")]);
  try {
    const res = await fetch(apiUrl("/session?id=" + encodeURIComponent(sessionId) + "&mode=full"), {
      credentials: "same-origin"
    });
    if (res.status === 401) { location.reload(); return; }
    const data = await res.json();
    if (!data.found || !data.session) {
      openModal("Not found", sessionId, [], [el("div", "empty", data.error || "Session not found.")]);
      return;
    }
    const s = data.session;
    const toggleBtn = el(
      "button",
      s.status === "active" ? "status-btn-done" : "status-btn-reopen",
      s.status === "active" ? "Mark Done" : "Reopen"
    );
    toggleBtn.type = "button";
    toggleBtn.addEventListener("click", () => {
      void setSessionStatus(s.sessionId, s.title, s.status === "active" ? "done" : "active", false);
    });

    const nodes = [];
    if (s.summary) {
      const sec = el("div");
      sec.appendChild(el("div", "sec-label", "Summary"));
      sec.appendChild(el("div", "sec-text", s.summary));
      nodes.push(sec);
    }
    if (s.currentState) {
      const sec = el("div");
      sec.appendChild(el("div", "sec-label", "Current State"));
      sec.appendChild(el("div", "sec-text", s.currentState));
      nodes.push(sec);
    }
    if (s.nextSteps && s.nextSteps.length) {
      const sec = el("div");
      sec.appendChild(el("div", "sec-label", "Next Steps"));
      const ul = el("ul", "sec-list");
      for (const x of s.nextSteps) ul.appendChild(el("li", "", x));
      sec.appendChild(ul);
      nodes.push(sec);
    }
    if (s.decisions && s.decisions.length) {
      const sec = el("div");
      sec.appendChild(el("div", "sec-label", "Decisions"));
      const ul = el("ul", "sec-list");
      for (const x of s.decisions) ul.appendChild(el("li", "", x));
      sec.appendChild(ul);
      nodes.push(sec);
    }
    if ((s.tags && s.tags.length) || (s.relatedRepos && s.relatedRepos.length) || (s.devices && s.devices.length)) {
      const sec = el("div");
      sec.appendChild(el("div", "sec-label", "Metadata"));
      const tg = el("div", "tags");
      for (const t of s.tags || []) tg.appendChild(el("span", "tag", "#" + t));
      for (const d of s.devices || []) tg.appendChild(el("span", "tag", "device:" + d));
      for (const r of s.relatedRepos || []) tg.appendChild(el("span", "tag", r));
      sec.appendChild(tg);
      nodes.push(sec);
    }
    if (s.checkpoints && s.checkpoints.length) {
      const sec = el("div");
      sec.appendChild(el("div", "sec-label", "Checkpoints (" + s.checkpoints.length + ")"));
      const list = el("div", "cp-list");
      for (const cp of [...s.checkpoints].reverse()) {
        const c = el("div", "cp-item");
        c.appendChild(el("div", "cp-meta", fmtTime(cp.atMs) + " · " + cp.nodeName));
        c.appendChild(el("div", "sec-text", cp.note));
        list.appendChild(c);
      }
      sec.appendChild(list);
      nodes.push(sec);
    }
    openModal(
      s.title,
      s.status.toUpperCase() + " · " + s.originNode + " · Updated " + fmtTime(s.updatedAtMs),
      [toggleBtn],
      nodes.length ? nodes : [el("div", "empty", "No additional details.")]
    );
  } catch {
    openModal("Error", sessionId, [], [el("div", "empty", "Failed to load session.")]);
  }
}

async function openMemoryModal(memoryId) {
  activeModalSessionId = null;
  openModal("Loading...", memoryId, [], [el("div", "empty", "Loading memory...")]);
  try {
    const res = await fetch(apiUrl("/memory?id=" + encodeURIComponent(memoryId)), {
      credentials: "same-origin"
    });
    if (res.status === 401) { location.reload(); return; }
    const data = await res.json();
    if (!data.found || !data.memory) {
      openModal("Not found", memoryId, [], [el("div", "empty", data.error || "Memory not found.")]);
      return;
    }
    const m = data.memory;
    const rev = m.revision || "1.0";
    const copyBtn = el("button", "", "Copy");
    copyBtn.type = "button";
    copyBtn.addEventListener("click", () => { void copyText(m.content || "", "memory"); });
    const nodes = [];
    if (m.tags && m.tags.length) {
      const tg = el("div", "tags");
      for (const t of m.tags) tg.appendChild(el("span", "tag", t));
      nodes.push(tg);
    }
    if (m.changeNote) {
      nodes.push(el("div", "mono-meta", "Change note: " + m.changeNote));
    }
    nodes.push(el("pre", "sec-pre", m.content || ""));
    const hist = Array.isArray(m.history) ? m.history : [];
    if (hist.length > 0) {
      const details = document.createElement("details");
      details.style.marginTop = "14px";
      const summary = document.createElement("summary");
      summary.className = "mono-meta";
      summary.style.cursor = "pointer";
      summary.textContent = "Revision history (" + hist.length + " previous)";
      details.appendChild(summary);
      for (const h of hist) {
        const revBox = document.createElement("details");
        revBox.style.marginTop = "8px";
        revBox.style.padding = "8px 10px";
        revBox.style.border = "1px solid var(--border)";
        revBox.style.borderRadius = "6px";
        const revSum = document.createElement("summary");
        revSum.className = "mono-meta";
        revSum.style.cursor = "pointer";
        revSum.style.wordBreak = "break-word";
        revSum.textContent =
          "v" + (h.revision || "1.0") +
          " · " + fmtTime(h.updatedAtMs) +
          " · " + (h.originNode || "node") +
          (h.changeNote ? " · " + h.changeNote : "");
        revBox.appendChild(revSum);
        const revTop = el("div", "item-top");
        revTop.style.marginTop = "8px";
        const revTitleWrap = el("div", "item-title-wrap");
        revTitleWrap.appendChild(el("div", "item-title", h.title || m.title));
        revTop.appendChild(revTitleWrap);
        const revCopy = el("button", "", "Copy v" + (h.revision || "1.0"));
        revCopy.type = "button";
        revCopy.style.flexShrink = "0";
        revCopy.style.whiteSpace = "nowrap";
        revCopy.addEventListener("click", ev => {
          ev.stopPropagation();
          void copyText(h.content || "", "memory v" + (h.revision || "1.0"));
        });
        revTop.appendChild(revCopy);
        revBox.appendChild(revTop);
        const revTags = el("div", "tags");
        revTags.style.marginTop = "6px";
        if (h.category) revTags.appendChild(el("span", "tag", h.category));
        if (Array.isArray(h.tags)) {
          for (const ht of h.tags) revTags.appendChild(el("span", "tag", ht));
        }
        if (revTags.childNodes.length) revBox.appendChild(revTags);
        revBox.appendChild(el("pre", "sec-pre", h.content || ""));
        details.appendChild(revBox);
      }
      nodes.push(details);
    }
    openModal(
      m.title,
      "v" + rev + " · " + m.category + " · " + m.memoryId + " · " + m.originNode + " · " + fmtTime(m.updatedAtMs),
      [copyBtn],
      nodes
    );
  } catch {
    openModal("Error", memoryId, [], [el("div", "empty", "Failed to load memory.")]);
  }
}

async function openPolicyModal() {
  activeModalSessionId = null;
  openModal("AGENTS.md", "Global Policy", [], [el("div", "empty", "Loading AGENTS.md...")]);
  try {
    const res = await fetch(apiUrl("/policy"), { credentials: "same-origin" });
    if (res.status === 401) { location.reload(); return; }
    const data = await res.json();
    if (!res.ok) {
      openModal("AGENTS.md", "Global Policy", [], [el("div", "empty", data.error || ("HTTP " + res.status))]);
      return;
    }
    if (!data.exists) {
      openModal("AGENTS.md", "Global Policy", [], [el("div", "empty", "Global AGENTS.md has not been created yet.")]);
      return;
    }
    const copyBtn = el("button", "", "Copy");
    copyBtn.type = "button";
    copyBtn.addEventListener("click", () => { void copyText(data.content || "", "AGENTS.md"); });
    openModal(
      "AGENTS.md",
      "Global Policy · " + (data.bytes || 0) + " bytes",
      [copyBtn],
      [el("pre", "sec-pre", data.content || "")]
    );
  } catch {
    openModal("Error", "AGENTS.md", [], [el("div", "empty", "Failed to load AGENTS.md.")]);
  }
}

function openUpstreamMcpModal(m) {
  activeModalSessionId = null;
  const toggleBtn = el(
    "button",
    m.enabled ? "status-btn-reopen" : "status-btn-done",
    m.enabled ? "Disable" : "Enable"
  );
  toggleBtn.type = "button";
  toggleBtn.addEventListener("click", () => { void toggleUpstreamMcp(m.id, !m.enabled); closeModal(); });
  const nodes = [];
  const meta = el("div");
  meta.appendChild(el("div", "sec-label", "Configuration"));
  const lines = [
    "ID: " + m.id,
    "Transport: " + m.transport,
    "Status: " + (m.enabled ? "ENABLED" : "DISABLED"),
    "Origin Node: " + (m.originNode || "-"),
    "Updated: " + fmtTime(m.updatedAtMs)
  ];
  if (m.transport === "stdio") {
    lines.push("Command: " + (m.command || "-") + (m.args && m.args.length ? " " + m.args.join(" ") : ""));
    if (m.idleTimeoutMs) lines.push("Idle Timeout: " + Math.round(m.idleTimeoutMs / 60000) + " min");
  } else {
    lines.push("URL: " + (m.url || "-"));
  }
  meta.appendChild(el("div", "sec-text", lines.join("\\n")));
  nodes.push(meta);
  if (m.description) {
    const ds = el("div");
    ds.appendChild(el("div", "sec-label", "Description"));
    ds.appendChild(el("div", "sec-text", m.description));
    nodes.push(ds);
  }
  const mapObj = m.transport === "stdio" ? m.env : m.headers;
  if (mapObj && Object.keys(mapObj).length) {
    const es = el("div");
    es.appendChild(el("div", "sec-label", m.transport === "stdio" ? "Env Placeholders" : (BOOT.installMode === "mini" ? "Headers (Redacted)" : "Header Placeholders")));
    es.appendChild(el("pre", "sec-pre", JSON.stringify(mapObj, null, 2)));
    nodes.push(es);
  }
  const modalActions = [toggleBtn];
  if (BOOT.installMode === "mini") {
    const delBtn = el("button", "btn-danger", "Delete");
    delBtn.type = "button";
    delBtn.addEventListener("click", () => { void deleteUpstreamMcp(m.id, m.name || m.id); });
    modalActions.push(delBtn);
  }
  openModal(m.name || m.id, m.transport.toUpperCase() + " MCP · " + (m.enabled ? "ENABLED" : "DISABLED"), modalActions, nodes);
}

function openAddUpstreamMcpModal() {
  activeModalSessionId = null;
  const form = document.createElement("form");
  form.className = "mini-form-grid";
  form.style.cssText = "display:flex;flex-direction:column;gap:12px";

  const mkField = (id, label, placeholder, type, required) => {
    const wrap = el("div", "mini-field");
    const lbl = el("label", "sec-label", label);
    lbl.htmlFor = id;
    const inp = document.createElement(type === "textarea" ? "textarea" : "input");
    inp.id = id;
    inp.className = "mini-input";
    if (type !== "textarea") inp.type = type || "text"; else inp.rows = 3;
    inp.placeholder = placeholder || "";
    if (required) inp.required = true;
    wrap.append(lbl, inp);
    return { wrap, inp };
  };

  const idField = mkField("mcpAddId", "ID (lowercase letters, digits, hyphens)", "my-mcp", "text", true);
  const nameField = mkField("mcpAddName", "Display Name (optional)", "My HTTPS MCP", "text", false);
  const urlField = mkField("mcpAddUrl", "HTTPS Endpoint URL (port 443)", "https://mcp.example.com/mcp", "url", true);
  const descField = mkField("mcpAddDesc", "Description (optional)", "Remote Streamable HTTP MCP server", "text", false);
  const headersField = mkField("mcpAddHeaders", "HTTP Headers (optional, one per line: Key: Value)", "Authorization: Bearer ...", "textarea", false);
  const errBox = el("div", "mono-meta sync-err", "");
  form.append(idField.wrap, nameField.wrap, urlField.wrap, descField.wrap, headersField.wrap, errBox);

  const saveBtn = el("button", "status-btn status-btn-done", "Save MCP");
  saveBtn.type = "button";
  const doSave = async () => {
    errBox.textContent = "";
    const id = idField.inp.value.trim();
    const url = urlField.inp.value.trim();
    if (!id || !url) {
      errBox.textContent = "ID and HTTPS URL are required.";
      return;
    }
    const headers = {};
    const rawHeaders = headersField.inp.value.trim();
    if (rawHeaders) {
      for (const line of rawHeaders.split(/\\r?\\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const idx = trimmed.indexOf(":");
        if (idx <= 0) {
          errBox.textContent = "Invalid header line (expected Key: Value): " + trimmed;
          return;
        }
        headers[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
      }
    }
    saveBtn.disabled = true;
    saveBtn.textContent = "Saving...";
    try {
      const res = await fetch(apiUrl("/upstream-mcp/save"), {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json", "x-nomsod-action": "1" },
        body: JSON.stringify({
          id,
          name: nameField.inp.value.trim() || undefined,
          description: descField.inp.value.trim() || undefined,
          url,
          headers: Object.keys(headers).length ? headers : undefined,
          enabled: true
        })
      });
      if (res.status === 401) { location.reload(); return; }
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.ok) {
        errBox.textContent = body.message || body.error || ("HTTP " + res.status);
        return;
      }
      closeModal();
      await loadOverview();
      showToast("Saved upstream MCP " + id);
    } catch {
      errBox.textContent = "Network error";
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = "Save MCP";
    }
  };
  saveBtn.addEventListener("click", () => { void doSave(); });
  form.addEventListener("submit", (e) => { e.preventDefault(); void doSave(); });
  openModal("Add HTTPS Upstream MCP", "Remote Streamable HTTP (https:// on port 443)", [saveBtn], [form]);
}

async function deleteUpstreamMcp(id, label) {
  const confirmed = await showConfirmDialog({
    title: "Delete Upstream MCP",
    message: 'Delete upstream MCP "' + (label || id) + '" from this workspace?',
    confirmLabel: "Delete"
  });
  if (!confirmed) return;
  try {
    const res = await fetch(apiUrl("/upstream-mcp/delete"), {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ id })
    });
    if (res.status === 401) { location.reload(); return; }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) {
      showToast("Delete failed: " + (body.error || res.status));
      return;
    }
    closeModal();
    await loadOverview();
    showToast("Deleted upstream MCP " + id);
  } catch {
    showToast("Network error");
  }
}

async function toggleUpstreamMcp(id, enabled) {
  try {
    const res = await fetch(apiUrl("/upstream-mcp/toggle"), {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ id, enabled })
    });
    if (res.status === 401) { location.reload(); return; }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) {
      showToast("Toggle failed: " + (body.error || res.status));
      return;
    }
    await loadOverview();
    showToast((enabled ? "Enabled " : "Disabled ") + id);
  } catch {
    showToast("Network error");
  }
}

function openRelayModal(r) {
  activeModalSessionId = null;
  const toggleBtn = el(
    "button",
    r.enabled ? "status-btn-reopen" : "status-btn-done",
    r.enabled ? "Disable" : "Enable"
  );
  toggleBtn.type = "button";
  toggleBtn.addEventListener("click", () => { void toggleRelay(r.id, !r.enabled); closeModal(); });
  const testBtn = el("button", "", "Test");
  testBtn.type = "button";
  testBtn.addEventListener("click", () => { void testRelayChannel(r.id); });
  const nodes = [];
  const meta = el("div");
  meta.appendChild(el("div", "sec-label", "Configuration"));
  const lines = [
    "ID: " + r.id,
    "Provider: " + r.provider,
    "Status: " + (r.enabled ? "ENABLED" : "DISABLED"),
    "Events: " + ((r.events && r.events.length) ? r.events.join(", ") : "manual only"),
    "Deliveries: " + (r.delivery ? r.delivery.deliveryCount : 0),
    "Last Delivered: " + (r.delivery && r.delivery.lastDeliveredAtMs ? fmtTime(r.delivery.lastDeliveredAtMs) : "-"),
    "Last Error: " + (r.delivery && r.delivery.lastError ? r.delivery.lastError : "none"),
    "Origin Node: " + (r.originNode || "-"),
    "Updated: " + fmtTime(r.updatedAtMs)
  ];
  meta.appendChild(el("div", "sec-text", lines.join("\\n")));
  nodes.push(meta);
  if (r.description) {
    const ds = el("div");
    ds.appendChild(el("div", "sec-label", "Description"));
    ds.appendChild(el("div", "sec-text", r.description));
    nodes.push(ds);
  }
  if (r.config && Object.keys(r.config).length) {
    const cs = el("div");
    cs.appendChild(el("div", "sec-label", "Channel Config (Placeholders)"));
    cs.appendChild(el("pre", "sec-pre", JSON.stringify(r.config, null, 2)));
    nodes.push(cs);
  }
  openModal(r.name || r.id, "RELAY · " + r.provider.toUpperCase() + " · " + (r.enabled ? "ENABLED" : "DISABLED"), [testBtn, toggleBtn], nodes);
}

async function toggleRelay(id, enabled) {
  try {
    const res = await fetch(apiUrl("/relay/toggle"), {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ id, enabled })
    });
    if (res.status === 401) { location.reload(); return; }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) {
      showToast("Toggle failed: " + (body.error || res.status));
      return;
    }
    await loadOverview();
    showToast((enabled ? "Enabled relay " : "Disabled relay ") + id);
  } catch {
    showToast("Network error");
  }
}

async function testRelayChannel(id) {
  try {
    const res = await fetch(apiUrl("/relay/test"), {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ id })
    });
    if (res.status === 401) { location.reload(); return; }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) {
      const errLabel = body.error || (body.result && body.result.errorClass) || res.status;
      showToast("Test failed: " + errLabel);
      return;
    }
    await loadOverview();
    showToast("Test sent to " + id);
  } catch {
    showToast("Network error");
  }
}

async function openSkillModal(skillName, fileName) {
  activeModalSessionId = null;
  openModal(skillName, fileName || "SKILL.md", [], [el("div", "empty", "Loading skill...")]);
  try {
    const qs = "name=" + encodeURIComponent(skillName) + (fileName ? "&file=" + encodeURIComponent(fileName) : "");
    const res = await fetch(apiUrl("/skill?" + qs), { credentials: "same-origin" });
    if (res.status === 401) { location.reload(); return; }
    const data = await res.json();
    if (!data.exists) {
      openModal("Not found", skillName, [], [el("div", "empty", data.error || "Skill not found.")]);
      return;
    }
    const copyBtn = el("button", "", "Copy");
    copyBtn.type = "button";
    copyBtn.addEventListener("click", () => { void copyText(data.content || "", skillName); });
    const nodes = [];
    if (data.files && data.files.length > 1) {
      const pills = el("div", "file-pills");
      for (const f of data.files) {
        const b = el("button", "file-pill" + (f === data.file ? " active" : ""), f);
        b.type = "button";
        b.addEventListener("click", () => { void openSkillModal(skillName, f); });
        pills.appendChild(b);
      }
      nodes.push(pills);
    }
    nodes.push(el("pre", "sec-pre", data.content || ""));
    openModal(skillName, (data.file || "SKILL.md") + " · " + (data.bytes || 0) + " bytes", [copyBtn], nodes);
  } catch {
    openModal("Error", skillName, [], [el("div", "empty", "Failed to load skill.")]);
  }
}

async function revokeMiniDevice(innerDeviceId, displayName, btnEl) {
  const confirmed = await showConfirmDialog({
    title: "Revoke Device",
    message: "Revoke access for " + (displayName || innerDeviceId) + "? Active connections will be closed immediately.",
    confirmLabel: "Revoke"
  });
  if (!confirmed) return;
  const prev = btnEl ? btnEl.textContent : "";
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = "Revoking...";
  }
  try {
    const res = await fetch(apiUrl("/device/revoke"), {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ innerDeviceId })
    });
    if (res.status === 401) { location.reload(); return; }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) {
      showToast("Revoke failed: " + (body.error || res.status));
      return;
    }
    showToast("Revoked device " + (displayName || innerDeviceId));
    closeModal();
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

async function openDeviceRoleSwitchModal(d, targetRole, btnEl) {
  const isPromote = targetRole === "both";
  const label = d.displayName || d.deviceId;
  const title = isPromote ? ("Promote " + label + " to Cluster Hub") : ("Switch " + label + " to Agent Only");
  const subtitle = (d.platform || "unknown") + " · " + (isPromote ? "Agent → Cluster Hub (Both)" : "Cluster Hub (Both) → Agent only");
  const prev = btnEl ? btnEl.textContent : "";
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = "Checking...";
  }
  let preflight = null;
  let preflightStatus = 0;
  try {
    const res = await fetch(apiUrl("/device/role"), {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ deviceId: d.deviceId, targetRole, dryRun: true })
    });
    if (res.status === 401) { location.reload(); return; }
    preflightStatus = res.status;
    preflight = await res.json().catch(() => ({}));
  } catch {
    showToast("Network error while checking prerequisites");
    return;
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = prev;
    }
  }
  const nodes = [];
  const missing = Array.isArray(preflight && preflight.missingPrerequisites) ? preflight.missingPrerequisites : [];
  const warnings = Array.isArray(preflight && preflight.warnings) ? preflight.warnings : [];
  const summarySec = el("div");
  summarySec.appendChild(el("div", "sec-label", "Preflight Check"));
  summarySec.appendChild(el("div", "sec-text", (preflight && preflight.message) || ("Status " + preflightStatus)));
  nodes.push(summarySec);
  if (preflight && preflight.installRoot) {
    const rootSec = el("div");
    rootSec.appendChild(el("div", "sec-label", "Install Location"));
    rootSec.appendChild(el("div", "sec-text", preflight.installRoot));
    nodes.push(rootSec);
  }
  if (missing.length) {
    const mSec = el("div");
    mSec.appendChild(el("div", "sec-label", "Missing Prerequisites"));
    mSec.appendChild(el("div", "sec-text", missing.map(item => "• " + item).join("\\n")));
    nodes.push(mSec);
  }
  if (warnings.length) {
    const wSec = el("div");
    wSec.appendChild(el("div", "sec-label", "What Will Happen"));
    wSec.appendChild(el("div", "sec-text", warnings.map(item => "• " + item).join("\\n")));
    nodes.push(wSec);
  }
  const modalActions = [];
  const canApply = Boolean(preflight && preflight.ok && missing.length === 0 && !(preflight.changed === false && preflight.currentRole === targetRole));
  if (canApply) {
    const applyBtn = el("button", isPromote ? "status-btn" : "btn-danger", isPromote ? "Confirm Promote to Hub" : "Confirm Switch to Agent");
    applyBtn.type = "button";
    applyBtn.addEventListener("click", async () => {
      applyBtn.disabled = true;
      const oldText = applyBtn.textContent;
      applyBtn.textContent = "Scheduling...";
      try {
        const res = await fetch(apiUrl("/device/role"), {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json", "x-nomsod-action": "1" },
          body: JSON.stringify({ deviceId: d.deviceId, targetRole, dryRun: false })
        });
        if (res.status === 401) { location.reload(); return; }
        const body = await res.json().catch(() => ({}));
        if (!res.ok || !body.ok) {
          showToast("Role switch failed: " + (body.message || body.error || res.status));
          applyBtn.disabled = false;
          applyBtn.textContent = oldText;
          return;
        }
        showToast(body.message || ("Scheduled role switch for " + label));
        closeModal();
        setTimeout(() => { void loadOverview(); }, 2500);
      } catch {
        showToast("Network error while switching role");
        applyBtn.disabled = false;
        applyBtn.textContent = oldText;
      }
    });
    modalActions.push(applyBtn);
  }
  openModal(title, subtitle, modalActions, nodes);
}

function openDeviceModal(d) {
  activeModalSessionId = null;
  const roleLabel = d.category === "cluster"
    ? "Cluster Node (Hub)"
    : d.category === "support"
      ? "Remote Support"
      : d.category === "ssh"
        ? "SSH Target (Agentless)"
        : "Agent Computer";
  const lines = [
    "Role: " + roleLabel,
    d.deviceId ? ("Device ID: " + d.deviceId) : null,
    d.hostname && d.hostname !== d.displayName ? ("Hostname: " + d.hostname) : null,
    d.sshHost ? ("SSH Endpoint: " + (d.sshUsername || "?") + "@" + d.sshHost + ":" + (d.sshPort || 22)) : null,
    d.sshViaNode ? ("Via Node: " + d.sshViaNode) : null,
    d.sshLastError ? ("Last Error: " + d.sshLastError) : null,
    d.sshMeshDeviceId
      ? ("SSH Mesh: " + (d.sshMeshRevoked ? "Revoked" : ((d.sshMeshUser ? d.sshMeshUser + "@" : "") + (d.sshMeshIp || "-") + ":" + (d.sshMeshPort || 22))))
      : null,
    "Platform: " + (d.platform || "unknown") + (d.arch && d.arch !== "unknown" ? " / " + d.arch : ""),
    d.version && d.category !== "ssh" ? ("Version: " + (/^\\d/.test(d.version) ? "v" : "") + d.version + (d.outdated ? " (update recommended)" : "")) : null,
    "Status: " + (d.revoked ? "REVOKED" : (d.online ? "ONLINE" : "OFFLINE")),
    d.hostNode ? ("Host hub: " + d.hostNode) : null,
    d.supportMode ? ("Support mode: " + (d.supportMode === "persistent" ? "Permanent" : "Temporary")) : null,
    "Last seen: " + (d.lastSeenAt ? (fmtRelativeTime(d.lastSeenAt) + " (" + fmtTime(Date.parse(d.lastSeenAt)) + ")") : "-"),
    d.firstPairedAt ? ("First connected: " + fmtTime(Date.parse(d.firstPairedAt))) : null
  ].filter(Boolean);
  const nodes = [];
  const meta = el("div");
  meta.appendChild(el("div", "sec-label", "Device Info"));
  meta.appendChild(el("div", "sec-text", lines.join("\\n")));
  nodes.push(meta);
  if (d.capabilities && d.capabilities.length) {
    const capSec = el("div");
    capSec.appendChild(el("div", "sec-label", "Capabilities (" + d.capabilities.length + ")"));
    const tg = el("div", "tags");
    for (const c of d.capabilities) tg.appendChild(el("span", "tag", c));
    capSec.appendChild(tg);
    nodes.push(capSec);
  }
  const actions = [];
  if (
    BOOT.installMode !== "mini" &&
    lastData &&
    lastData.roleSwitchEnabled &&
    d.online &&
    (d.category === "cluster" || d.category === "agent") &&
    (d.platform === "win32" || d.platform === "darwin")
  ) {
    const targetRole = d.category === "cluster" ? "agent" : "both";
    const roleBtn = el("button", "status-btn", targetRole === "agent" ? "Make Agent" : "Promote to Hub");
    roleBtn.type = "button";
    roleBtn.addEventListener("click", () => {
      void openDeviceRoleSwitchModal(d, targetRole, roleBtn);
    });
    actions.push(roleBtn);
  }
  if (d.category === "support" && BOOT.capabilities.showSupportGuests) {
    const renameBtn = el("button", "status-btn", "Rename");
    renameBtn.type = "button";
    renameBtn.addEventListener("click", () => {
      closeModal();
      void renameSupportSessionUi(d.supportSessionId || d.deviceId, d.displayName, null);
    });
    actions.push(renameBtn);
  }
  if (d.category === "ssh" && BOOT.capabilities.showSshTargets) {
    const tbtn = el("button", "status-btn", "Test SSH");
    tbtn.type = "button";
    tbtn.addEventListener("click", () => {
      void testSshTargetUi(d.sshTargetId || d.deviceId, tbtn);
    });
    actions.push(tbtn);
    const sbtn = el("button", "status-btn", "Sync Keys");
    sbtn.type = "button";
    sbtn.addEventListener("click", () => {
      void syncSshTargetKeysUi(d.sshTargetId || d.deviceId, sbtn, true);
    });
    actions.push(sbtn);
    const kbtn = el("button", "status-btn", "Key Cmd");
    kbtn.type = "button";
    kbtn.addEventListener("click", () => {
      closeModal();
      openSshKeyCmdModal(d.displayName);
    });
    actions.push(kbtn);
  }
  if (BOOT.capabilities.showSshMesh && (d.category === "cluster" || d.category === "agent") && d.sshMeshDeviceId && !d.sshMeshRevoked) {
    const revBtn = el("button", "btn-danger", "Revoke SSH Key");
    revBtn.type = "button";
    revBtn.addEventListener("click", () => {
      void revokeSshNode(d.sshMeshDeviceId, d.hostname || d.displayName, revBtn);
    });
    actions.push(revBtn);
  }
  if (BOOT.capabilities.canRevokeDevice && d.category === "agent" && !d.revoked) {
    const revDevBtn = el("button", "btn-danger", "Revoke Device");
    revDevBtn.type = "button";
    revDevBtn.addEventListener("click", () => {
      void revokeMiniDevice(d.deviceId, d.displayName, revDevBtn);
    });
    actions.push(revDevBtn);
  }
  openModal(d.displayName, (d.revoked ? "REVOKED" : (d.online ? "ONLINE" : "OFFLINE")) + " · " + roleLabel, actions, nodes);
}

function openAuditModal(entry) {
  activeModalSessionId = null;
  const nodes = [];
  const meta = el("div");
  meta.appendChild(el("div", "sec-label", "Execution"));
  meta.appendChild(el("div", "sec-text",
    "Status: " + (entry.ok ? "OK" : "ERROR") + "\\n" +
    "Duration: " + (entry.durationMs || 0) + " ms\\n" +
    "Device: " + (entry.deviceName || entry.deviceId || "cluster") + "\\n" +
    (entry.reqId ? "Request ID: " + entry.reqId + "\\n" : "") +
    "Time: " + fmtTime(Date.parse(entry.ts))
  ));
  nodes.push(meta);
  if (entry.error) {
    const es = el("div");
    es.appendChild(el("div", "sec-label", "Error"));
    es.appendChild(el("pre", "sec-pre", entry.error));
    nodes.push(es);
  }
  if (entry.args !== undefined) {
    const as = el("div");
    as.appendChild(el("div", "sec-label", "Arguments (Redacted)"));
    as.appendChild(el("pre", "sec-pre", JSON.stringify(entry.args, null, 2)));
    nodes.push(as);
  }
  const actions = [];
  if (entry.reqId) {
    const traceBtn = el("button", "btn btn-sm", "Trace reqId");
    traceBtn.type = "button";
    traceBtn.addEventListener("click", () => {
      closeModal();
      activityReqId = String(entry.reqId);
      void loadActivity();
    });
    actions.push(traceBtn);
  }
  openModal(entry.tool, (entry.ok ? "OK" : "ERROR") + " · " + (entry.durationMs || 0) + "ms", actions, nodes);
}

async function revokeSshNode(deviceId, hostname, btnEl) {
  if (!BOOT.capabilities.showSshMesh) return;
  const confirmed = await showConfirmDialog({
    title: "Revoke SSH Mesh Access",
    message: "Revoke SSH mesh access for " + (hostname || deviceId) + "?",
    confirmLabel: "Revoke"
  });
  if (!confirmed) return;
  const prev = btnEl ? btnEl.textContent : "";
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = "Revoking...";
  }
  try {
    const res = await fetch(apiUrl("/ssh-mesh/revoke"), {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ deviceId })
    });
    if (res.status === 401) { location.reload(); return; }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) {
      showToast("Revoke failed: " + (body.error || res.status));
      return;
    }
    showToast("Revoked " + (hostname || deviceId));
    closeModal();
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

async function openClusterSyncModal() {
  if (!BOOT.capabilities.showClusterSync) return;
  activeModalSessionId = null;
  openModal("Cluster Sync Status", "Checking stores...", [], [el("div", "empty", "Loading...")]);
  try {
    const res = await fetch(apiUrl("/ssh-mesh"), { credentials: "same-origin" });
    if (res.status === 401) { location.reload(); return; }
    const data = await res.json();
    const stores = Array.isArray(data.stores) ? data.stores : [];
    const nodes = [];

    if (data.releaseCockpit) {
      const rc = data.releaseCockpit;
      const rcSec = el("div");
      rcSec.appendChild(el("div", "sec-label", "Release & Cluster Cockpit"));
      const grid = el("div", "cockpit-grid");
      const stats = [
        ["Release", rc.activeReleaseId || (lastData && lastData.version ? "v" + lastData.version : "-")],
        ["Runtime", rc.runtimeAlive ? "ALIVE" : "DOWN"],
        ["Tunnel", rc.tunnelReady ? "READY" : "NOT READY"],
        ["Drain", rc.drainRecommended ? "RECOMMENDED" : "NORMAL"],
        ["Consistency", rc.consistent ? "OK" : ("MISSING " + (rc.missingDevices || 0))]
      ];
      for (const [k, v] of stats) {
        const st = el("div", "cockpit-stat");
        st.appendChild(el("div", "k", k));
        st.appendChild(el("div", "v", v));
        grid.appendChild(st);
      }
      rcSec.appendChild(grid);
      if (Array.isArray(rc.peers) && rc.peers.length > 0) {
        const pg = el("div", "sync-grid");
        pg.style.marginTop = "6px";
        for (const p of rc.peers) {
          const r = el("div", "sync-row");
          const left = el("div", "item-title-wrap");
          left.appendChild(el("span", "dot " + (p.reachable ? "ok" : "warn")));
          left.appendChild(el("span", "", p.gatewayNode || p.hubId || "peer"));
          r.appendChild(left);
          const meta = p.reachable
            ? (p.devices || 0) + " dev · tunnel " + (p.tunnelReady ? "ready" : "down")
            : "unreachable";
          r.appendChild(el("span", "mono-meta" + (p.reachable ? "" : " sync-err"), meta));
          pg.appendChild(r);
        }
        rcSec.appendChild(pg);
      }
      nodes.push(rcSec);
    }

    const modalActions = [];
    if (data.syncReposEnabled) {
      const syncRepoBtn = el("button", "btn-ghost", "Sync Dev Repos");
      syncRepoBtn.type = "button";
      syncRepoBtn.addEventListener("click", async () => {
        const prev = syncRepoBtn.textContent;
        syncRepoBtn.disabled = true;
        syncRepoBtn.textContent = "Syncing...";
        try {
          const sr = await fetch(apiUrl("/cluster/sync-repos"), {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json", "x-nomsod-action": "1" },
            body: "{}"
          });
          if (sr.status === 401) { location.reload(); return; }
          const sb = await sr.json().catch(() => ({}));
          if (!sr.ok || !sb.ok) {
            showToast("Repo sync failed: " + (sb.error || sr.status));
          } else {
            const summary = (sb.results || []).map(x => x.node + ": " + x.status).join(", ") || "Done";
            showToast("Repos synced — " + summary);
            void loadOverview();
            void openClusterSyncModal();
          }
        } catch {
          showToast("Network error during repo sync");
        } finally {
          syncRepoBtn.disabled = false;
          syncRepoBtn.textContent = prev;
        }
      });
      modalActions.push(syncRepoBtn);
    }

    if (lastData && Array.isArray(lastData.alerts) && lastData.alerts.length > 0) {
      const alertSec = el("div");
      alertSec.appendChild(el("div", "sec-label", "Active Alerts (" + lastData.alerts.length + ")"));
      const al = el("ul", "sec-list");
      for (const a of lastData.alerts) {
        const li = el("li", "sync-err", a);
        al.appendChild(li);
      }
      alertSec.appendChild(al);
      nodes.push(alertSec);
    }

    const syncSec = el("div");
    syncSec.appendChild(el("div", "sec-label", "Cluster Stores (" + stores.length + ")"));
    const sg = el("div", "sync-grid");
    for (const st of stores) {
      const r = el("div", "sync-row");
      const left = el("div", "item-title-wrap");
      const dotCls = st.lastSyncError ? "warn" : (st.lastSyncAt ? "ok" : "");
      left.appendChild(el("span", "dot " + dotCls));
      left.appendChild(el("span", "", st.name));
      r.appendChild(left);
      const rightText = st.lastSyncError
        ? "ERR: " + st.lastSyncError
        : (st.lastSyncPeersReached || 0) + " peer(s) · " + (st.lastSyncAt ? fmtShortTime(Date.parse(st.lastSyncAt)) : "pending");
      r.appendChild(el("span", "mono-meta" + (st.lastSyncError ? " sync-err" : ""), rightText));
      sg.appendChild(r);
    }
    syncSec.appendChild(sg);
    nodes.push(syncSec);

    const errCount = stores.filter(st => Boolean(st.lastSyncError)).length;
    const sub = errCount > 0
      ? errCount + " store error(s) · " + stores.length + " stores"
      : stores.length + " stores healthy";
    openModal("Cluster Sync Status", sub, modalActions, nodes);
  } catch {
    openModal("Error", "Cluster Sync Status", [], [el("div", "empty", "Failed to load cluster sync status.")]);
  }
}

`;

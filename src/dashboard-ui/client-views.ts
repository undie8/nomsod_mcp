export const DASHBOARD_CLIENT_VIEWS_SCRIPT = `
function renderDevicesView(box) {
  const allItems = Array.isArray(lastData && lastData.deviceInventory) ? lastData.deviceInventory : [];
  const q = document.getElementById("searchBox").value.trim().toLowerCase();

  const onlineTotal = allItems.filter(d => d.online).length;
  const offlineTotal = allItems.length - onlineTotal;

  const filterBar = el("div", "activity-bar");
  const filterDefs = [
    ["all", "All (" + allItems.length + ")"],
    ["online", "Online (" + onlineTotal + ")"],
    ["offline", "Offline (" + offlineTotal + ")"]
  ];
  for (const [mode, label] of filterDefs) {
    const b = el("button", "filter-pill" + (deviceFilter === mode ? " active" : ""), label);
    b.type = "button";
    b.addEventListener("click", () => {
      deviceFilter = mode;
      renderList();
    });
    filterBar.appendChild(b);
  }
  box.appendChild(filterBar);

  const filtered = allItems.filter(d => {
    if (deviceFilter === "online" && !d.online) return false;
    if (deviceFilter === "offline" && d.online) return false;
    if (!q) return true;
    const hay = [
      d.displayName,
      d.hostname,
      d.deviceId,
      d.innerDeviceId,
      d.platform,
      d.arch,
      d.version,
      d.category,
      d.status,
      d.hostNode,
      d.sshMeshIp,
      d.sshHost
    ].filter(Boolean).join(" ").toLowerCase();
    return hay.includes(q);
  });

  if (!filtered.length) {
    box.appendChild(el("div", "empty", "No devices matched."));
    return;
  }

  const wrap = el("div", "install-wrap");
  const isMini = BOOT.installMode === "mini";
  const groups = isMini
    ? [{ key: "agent", title: "AGENT COMPUTERS", badge: "Agent" }]
    : [
        { key: "cluster", title: "CLUSTER NODES (HUB)", badge: "Cluster" },
        { key: "agent", title: "AGENT COMPUTERS", badge: "Agent" },
        ...(BOOT.capabilities.showSupportGuests
          ? [{ key: "support", title: "REMOTE SUPPORT", badge: "Remote Support" }]
          : []),
        ...(BOOT.capabilities.showSshTargets
          ? [{ key: "ssh", title: "SSH TARGETS (AGENTLESS)", badge: "SSH Target" }]
          : [])
      ];

  for (const grp of groups) {
    const items = filtered.filter(d => d.category === grp.key);
    const totalInGrp = allItems.filter(d => d.category === grp.key);
    const onlineInGrp = totalInGrp.filter(d => d.online).length;
    if (!items.length && (q || deviceFilter !== "all")) continue;

    const sec = el("div", "install-group");
    if (grp.key === "ssh" && totalInGrp.length > 0 && BOOT.capabilities.showSshTargets) {
      const hdr = el("div", "item-top");
      hdr.appendChild(el("div", "install-group-title", grp.title + " · " + onlineInGrp + "/" + totalInGrp.length + " online"));
      const syncAllBtn = el("button", "status-btn", "Sync All Keys");
      syncAllBtn.type = "button";
      syncAllBtn.addEventListener("click", () => { void syncSshTargetKeysUi(null, syncAllBtn, true); });
      hdr.appendChild(syncAllBtn);
      sec.appendChild(hdr);
    } else {
      sec.appendChild(el("div", "install-group-title", grp.title + " · " + onlineInGrp + "/" + totalInGrp.length + " online"));
    }

    if (!items.length) {
      const emptyCard = el("div", "install-card");
      emptyCard.appendChild(el("div", "install-desc", "No devices in this category yet."));
      sec.appendChild(emptyCard);
    } else {
      for (const d of items) {
        const card = el("div", "item");
        card.style.border = "1px solid var(--border)";
        card.style.borderRadius = "8px";
        card.addEventListener("click", () => openDeviceModal(d));

        const top = el("div", "item-top");
        const tw = el("div", "item-title-wrap");
        tw.appendChild(el("span", "dot " + (d.online ? "ok" : "")));
        tw.appendChild(el("div", "item-title", d.displayName));
        const roleTag = d.category === "support"
          ? (grp.badge + (d.supportMode === "persistent" ? " · Permanent" : " · Temp"))
          : grp.badge;
        tw.appendChild(el("span", "tag", roleTag));
        if (d.outdated) {
          tw.appendChild(el("span", "tag mini-tag-warn", "outdated"));
        }
        if (d.status === "revoked") {
          tw.appendChild(el("span", "tag mini-tag-revoked", "REVOKED"));
        }
        top.appendChild(tw);

        const right = el("div", "item-right");
        right.appendChild(el("span", "mono-meta", d.status === "revoked" ? "REVOKED" : (d.online ? "ONLINE" : "OFFLINE")));
        if (
          !isMini &&
          lastData &&
          lastData.roleSwitchEnabled &&
          d.online &&
          (d.category === "cluster" || d.category === "agent") &&
          (d.platform === "win32" || d.platform === "darwin")
        ) {
          const targetRole = d.category === "cluster" ? "agent" : "both";
          const roleBtn = el("button", "status-btn", targetRole === "agent" ? "Make Agent" : "Promote to Hub");
          roleBtn.type = "button";
          roleBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            void openDeviceRoleSwitchModal(d, targetRole, roleBtn);
          });
          right.appendChild(roleBtn);
        }
        if (d.category === "agent" && BOOT.capabilities.canRevokeDevice && d.status !== "revoked") {
          const rdvBtn = el("button", "status-btn status-btn-reopen", "Revoke");
          rdvBtn.type = "button";
          rdvBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            void revokeMiniDevice(d.innerDeviceId || d.deviceId, d.displayName, rdvBtn);
          });
          right.appendChild(rdvBtn);
        }
        if (d.category === "support" && BOOT.capabilities.showSupportGuests) {
          const rbtn = el("button", "status-btn", "Rename");
          rbtn.type = "button";
          rbtn.addEventListener("click", (e) => {
            e.stopPropagation();
            void renameSupportSessionUi(d.supportSessionId || d.deviceId, d.displayName, rbtn);
          });
          right.appendChild(rbtn);

          const ebtn = el("button", "status-btn status-btn-reopen", "End Support");
          ebtn.type = "button";
          ebtn.addEventListener("click", (e) => {
            e.stopPropagation();
            void revokeSupportSession(d.supportSessionId || d.deviceId, ebtn);
          });
          right.appendChild(ebtn);
        }
        if (d.category === "ssh" && BOOT.capabilities.showSshTargets) {
          const tbtn = el("button", "status-btn", "Test");
          tbtn.type = "button";
          tbtn.addEventListener("click", (e) => {
            e.stopPropagation();
            void testSshTargetUi(d.sshTargetId || d.deviceId, tbtn);
          });
          right.appendChild(tbtn);

          const sbtn = el("button", "status-btn", "Sync Keys");
          sbtn.type = "button";
          sbtn.addEventListener("click", (e) => {
            e.stopPropagation();
            void syncSshTargetKeysUi(d.sshTargetId || d.deviceId, sbtn, true);
          });
          right.appendChild(sbtn);

          const kbtn = el("button", "status-btn", "Key Cmd");
          kbtn.type = "button";
          kbtn.addEventListener("click", (e) => {
            e.stopPropagation();
            openSshKeyCmdModal(d.displayName);
          });
          right.appendChild(kbtn);

          const dbtn = el("button", "status-btn status-btn-reopen", "Remove");
          dbtn.type = "button";
          dbtn.addEventListener("click", (e) => {
            e.stopPropagation();
            void deleteSshTargetUi(d.sshTargetId || d.deviceId, d.displayName, dbtn);
          });
          right.appendChild(dbtn);
        }
        top.appendChild(right);
        card.appendChild(top);

        const foot = el("div", "item-foot");
        const parts = [];
        if (d.platform || d.arch) {
          const cleanArch = d.arch && d.arch !== "unknown" ? d.arch : "";
          parts.push(d.platform && cleanArch ? (d.platform + "/" + cleanArch) : (d.platform || cleanArch));
        }
        if (d.version && d.category !== "ssh") parts.push((/^\\d/.test(String(d.version)) ? "v" : "") + d.version);
        if (d.hostname && d.hostname.toLowerCase() !== (d.displayName || "").toLowerCase()) {
          parts.push("host: " + d.hostname);
        }
        if (BOOT.capabilities.showSshMesh && (d.category === "cluster" || d.category === "agent") && d.sshMeshIp && !d.sshMeshRevoked) {
          parts.push("ssh: " + d.sshMeshIp);
        }
        if (d.category === "support" && d.hostNode && d.online) {
          parts.push("via " + d.hostNode);
        }
        if (d.category === "ssh" && d.sshHost) {
          parts.push((d.sshUsername || "?") + "@" + d.sshHost + ":" + (d.sshPort || 22));
          if (d.hostNode) parts.push("via " + d.hostNode);
          if (typeof d.sshSyncedKeyCount === "number") parts.push(d.sshSyncedKeyCount + " keys synced");
        }
        const seenStr = d.online
          ? "Active now"
          : (d.lastSeenAt ? ("Last seen " + fmtRelativeTime(d.lastSeenAt) + " (" + fmtShortTime(Date.parse(d.lastSeenAt)) + ")") : "Never connected");
        parts.push(seenStr);
        foot.appendChild(el("span", "mono-meta", parts.join(" · ")));
        foot.appendChild(el("span", "mono-meta", d.deviceId));
        card.appendChild(foot);
        sec.appendChild(card);
      }
    }
    wrap.appendChild(sec);
  }
  box.appendChild(wrap);
}

function renderIntegrationsView(box) {
  const isMini = BOOT.installMode === "mini";
  const rawMcps = Array.isArray(lastData && lastData.upstreamMcps) ? lastData.upstreamMcps : [];
  const allMcps = isMini
    ? rawMcps.filter(m => m && m.transport !== "stdio")
    : rawMcps;
  const allRelays = isMini ? [] : (Array.isArray(lastData && lastData.relays) ? lastData.relays : []);
  const q = document.getElementById("searchBox").value.trim().toLowerCase();

  if (isMini && integrationFilter === "relay") {
    integrationFilter = "all";
  }

  const filterBar = el("div", "activity-bar");
  const filterDefs = isMini
    ? [["all", "HTTPS MCP Servers (" + allMcps.length + ")"]]
    : [
        ["all", "All (" + (allMcps.length + allRelays.length) + ")"],
        ["mcp", "MCP Servers (" + allMcps.length + ")"],
        ["relay", "Relays (" + allRelays.length + ")"]
      ];
  for (const [mode, label] of filterDefs) {
    const b = el("button", "filter-pill" + (integrationFilter === mode ? " active" : ""), label);
    b.type = "button";
    b.addEventListener("click", () => {
      integrationFilter = mode;
      renderList();
    });
    filterBar.appendChild(b);
  }
  if (isMini) {
    const addBtn = el("button", "status-btn status-btn-done", "+ Add HTTPS MCP");
    addBtn.type = "button";
    addBtn.style.marginLeft = "auto";
    addBtn.addEventListener("click", () => openAddUpstreamMcpModal());
    filterBar.appendChild(addBtn);
  }
  box.appendChild(filterBar);

  const mcps = (integrationFilter === "relay" ? [] : allMcps).filter(m =>
    !q ||
    (m.id || "").toLowerCase().includes(q) ||
    (m.name || "").toLowerCase().includes(q) ||
    (m.description || "").toLowerCase().includes(q) ||
    (m.command || "").toLowerCase().includes(q) ||
    (m.url || "").toLowerCase().includes(q) ||
    (m.transport || "").toLowerCase().includes(q) ||
    "mcp".includes(q)
  );
  const relays = (isMini || integrationFilter === "mcp" ? [] : allRelays).filter(r =>
    !q ||
    (r.id || "").toLowerCase().includes(q) ||
    (r.name || "").toLowerCase().includes(q) ||
    (r.provider || "").toLowerCase().includes(q) ||
    (r.description || "").toLowerCase().includes(q) ||
    "relay".includes(q)
  );

  if (!mcps.length && !relays.length && q) {
    box.appendChild(el("div", "empty", "No integrations matched."));
    return;
  }

  const wrap = el("div", "install-wrap");

  if (integrationFilter !== "relay" && (mcps.length || (!q && integrationFilter === "all"))) {
    const enabledMcps = allMcps.filter(m => m.enabled).length;
    const sec = el("div", "install-group");
    sec.appendChild(el("div", "install-group-title", "UPSTREAM MCP SERVERS · " + enabledMcps + "/" + allMcps.length + " enabled"));
    if (!mcps.length) {
      const emptyCard = el("div", "install-card");
      emptyCard.appendChild(el("div", "install-desc", isMini ? "No HTTPS upstream MCP servers configured yet. Click '+ Add HTTPS MCP' to connect one." : "No upstream MCP servers configured yet."));
      sec.appendChild(emptyCard);
    } else {
      for (const m of mcps) {
        const card = el("div", "item");
        card.style.border = "1px solid var(--border)";
        card.style.borderRadius = "8px";
        card.addEventListener("click", () => openUpstreamMcpModal(m));
        const mtop = el("div", "item-top");
        const tw = el("div", "item-title-wrap");
        tw.appendChild(el("span", "dot " + (m.enabled ? "ok" : "")));
        tw.appendChild(el("div", "item-title", m.name || m.id));
        tw.appendChild(el("span", "tag", "MCP · " + m.transport));
        mtop.appendChild(tw);
        const right = el("div", "item-right");
        const tbtn = el("button", "status-btn " + (m.enabled ? "status-btn-reopen" : "status-btn-done"), m.enabled ? "Disable" : "Enable");
        tbtn.type = "button";
        tbtn.addEventListener("click", (e) => {
          e.stopPropagation();
          void toggleUpstreamMcp(m.id, !m.enabled);
        });
        right.appendChild(tbtn);
        if (isMini) {
          const dbtn = el("button", "status-btn status-btn-reopen", "Delete");
          dbtn.type = "button";
          dbtn.addEventListener("click", (e) => {
            e.stopPropagation();
            void deleteUpstreamMcp(m.id, m.name || m.id);
          });
          right.appendChild(dbtn);
        }
        mtop.appendChild(right);
        card.appendChild(mtop);
        if (m.description) card.appendChild(el("div", "item-desc", m.description));
        const foot = el("div", "item-foot");
        foot.appendChild(el("span", "mono-meta", m.id + " · " + (m.transport === "stdio" ? (m.command || "") : (m.url || ""))));
        card.appendChild(foot);
        sec.appendChild(card);
      }
    }
    wrap.appendChild(sec);
  }

  if (!isMini && integrationFilter !== "mcp" && (relays.length || (!q && integrationFilter === "all"))) {
    const enabledRelays = allRelays.filter(r => r.enabled).length;
    const sec = el("div", "install-group");
    sec.appendChild(el("div", "install-group-title", "NOTIFICATION RELAYS · " + enabledRelays + "/" + allRelays.length + " enabled"));
    if (!relays.length) {
      const emptyCard = el("div", "install-card");
      emptyCard.appendChild(el("div", "install-desc", "No notification relays configured yet."));
      sec.appendChild(emptyCard);
    } else {
      for (const r of relays) {
        const card = el("div", "item");
        card.style.border = "1px solid var(--border)";
        card.style.borderRadius = "8px";
        card.addEventListener("click", () => openRelayModal(r));
        const rtop = el("div", "item-top");
        const tw = el("div", "item-title-wrap");
        tw.appendChild(el("span", "dot " + (r.enabled ? "ok" : "")));
        tw.appendChild(el("div", "item-title", r.name || r.id));
        tw.appendChild(el("span", "tag", "Relay · " + r.provider));
        rtop.appendChild(tw);
        const right = el("div", "item-right");
        const testBtn = el("button", "status-btn", "Test");
        testBtn.type = "button";
        testBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          void testRelayChannel(r.id);
        });
        right.appendChild(testBtn);
        const tbtn = el("button", "status-btn " + (r.enabled ? "status-btn-reopen" : "status-btn-done"), r.enabled ? "Disable" : "Enable");
        tbtn.type = "button";
        tbtn.addEventListener("click", (e) => {
          e.stopPropagation();
          void toggleRelay(r.id, !r.enabled);
        });
        right.appendChild(tbtn);
        rtop.appendChild(right);
        card.appendChild(rtop);
        if (r.description) card.appendChild(el("div", "item-desc", r.description));
        const foot = el("div", "item-foot");
        foot.appendChild(el("span", "mono-meta", r.id + " · events: " + ((r.events && r.events.length) ? r.events.join(", ") : "manual")));
        card.appendChild(foot);
        sec.appendChild(card);
      }
    }
    wrap.appendChild(sec);
  }

  box.appendChild(wrap);
}

function renderList() {
  const box = document.getElementById("listContainer");
  box.textContent = "";

  if (currentTab === "install" && (lastData || BOOT.installMode === "mini")) {
    renderInstallView(box);
    return;
  }
  if (lastOverviewDenied) {
    box.appendChild(el("div", "empty", lastOverviewDenied.message || "Admin data access is currently disabled for this cluster. Containment controls remain available above."));
    return;
  }
  if (!lastData) return;

  if (currentTab === "install") {
    renderInstallView(box);
    return;
  }
  if (currentTab === "devices") {
    renderDevicesView(box);
    return;
  }
  if (currentTab === "integrations") {
    renderIntegrationsView(box);
    return;
  }
  if (currentTab === "activity") {
    renderActivityView(box);
    return;
  }

  const list = el("div", "list");
  if (currentTab === "sessions") {
    const items = lastData.sessions || [];
    if (!items.length) { box.appendChild(el("div", "empty", "No sessions matched.")); return; }
    for (const s of items) {
      const row = el("div", "item");
      row.addEventListener("click", () => { void openSessionModal(s.sessionId); });

      const top = el("div", "item-top");
      const tw = el("div", "item-title-wrap");
      tw.appendChild(el("span", "dot " + (s.status === "active" ? "ok" : "")));
      tw.appendChild(el("div", "item-title", s.title));
      top.appendChild(tw);

      const right = el("div", "item-right");
      if (s.staleDays) right.appendChild(el("span", "mono-meta", s.staleDays + "d stale"));
      const isBusy = busySessions.has(s.sessionId);
      const btn = el(
        "button",
        "status-btn " + (s.status === "active" ? "status-btn-done" : "status-btn-reopen"),
        isBusy ? "..." : (s.status === "active" ? "Done" : "Reopen")
      );
      btn.type = "button";
      btn.disabled = isBusy;
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        void setSessionStatus(s.sessionId, s.title, s.status === "active" ? "done" : "active", false);
      });
      right.appendChild(btn);
      top.appendChild(right);
      row.appendChild(top);

      const desc = s.matchSnippet || s.summaryPreview || "";
      if (desc) row.appendChild(el("div", "item-desc", desc));

      const foot = el("div", "item-foot");
      foot.appendChild(el("span", "mono-meta", s.originNode + " · " + s.checkpointCount + " cp · " + fmtShortTime(s.updatedAtMs)));
      if (s.tags && s.tags.length) {
        const tg = el("div", "tags");
        for (const t of s.tags.slice(0, 5)) tg.appendChild(el("span", "tag", t));
        foot.appendChild(tg);
      }
      row.appendChild(foot);
      list.appendChild(row);
    }
    const matchedTotal = typeof lastData.sessionsMatchedTotal === "number"
      ? lastData.sessionsMatchedTotal
      : ((lastData.stores && lastData.stores.sessions && lastData.stores.sessions.totalSessions) || items.length);
    if (matchedTotal > items.length || sessionLimit > 50) {
      const moreBar = el("div", "activity-bar");
      moreBar.appendChild(el("span", "mono-meta", "Showing " + items.length + " of " + matchedTotal + " sessions"));
      if (items.length < matchedTotal && sessionLimit < 200) {
        const moreBtn = el("button", "status-btn", "Load more");
        moreBtn.type = "button";
        moreBtn.addEventListener("click", () => {
          sessionLimit = Math.min(200, sessionLimit + 50);
          void loadOverview();
        });
        moreBar.appendChild(moreBtn);
      }
      list.appendChild(moreBar);
    }
  } else if (currentTab === "memories") {
    const items = lastData.memories || [];
    if (!items.length) { box.appendChild(el("div", "empty", "No long-term memories yet.")); return; }
    for (const m of items) {
      const row = el("div", "item");
      row.addEventListener("click", () => { void openMemoryModal(m.memoryId); });

      const top = el("div", "item-top");
      const tw = el("div", "item-title-wrap");
      tw.appendChild(el("div", "item-title", m.title));
      top.appendChild(tw);
      const right = el("div", "item-right tags");
      right.appendChild(el("span", "tag", "v" + (m.revision || "1.0")));
      right.appendChild(el("span", "tag", m.category));
      top.appendChild(right);
      row.appendChild(top);

      const desc = m.matchSnippet || m.preview || "";
      if (desc) row.appendChild(el("div", "item-desc", desc));

      const foot = el("div", "item-foot");
      foot.appendChild(
        el(
          "span",
          "mono-meta",
          m.originNode +
            (m.historyCount ? " · " + m.historyCount + " rev" : "") +
            " · " +
            fmtShortTime(m.updatedAtMs)
        )
      );
      if (m.tags && m.tags.length) {
        const tg = el("div", "tags");
        for (const t of m.tags.slice(0, 5)) tg.appendChild(el("span", "tag", t));
        foot.appendChild(tg);
      }
      row.appendChild(foot);
      list.appendChild(row);
    }
  } else {
    const q = document.getElementById("searchBox").value.trim().toLowerCase();
    const policyExists = Boolean(lastData.stores && lastData.stores.profile && lastData.stores.profile.policyExists);
    const showPolicy =
      policyExists &&
      (!q || "agents.md".includes(q) || "global policy".includes(q) || "policy".includes(q));
    const items = (lastData.skills || []).filter(sk =>
      !q || sk.name.toLowerCase().includes(q) || (sk.description || "").toLowerCase().includes(q)
    );
    if (!showPolicy && !items.length) { box.appendChild(el("div", "empty", "No profile entries matched.")); return; }
    if (showPolicy) {
      const prow = el("div", "item");
      prow.addEventListener("click", () => { void openPolicyModal(); });
      const ptop = el("div", "item-top");
      ptop.appendChild(el("div", "item-title", "AGENTS.md"));
      ptop.appendChild(el("span", "tag", "Global Policy"));
      prow.appendChild(ptop);
      prow.appendChild(el("div", "item-desc", BOOT.installMode === "mini" ? "Workspace-synced global instructions & rules for your devices." : "Cluster-synced global instructions & rules for all agents."));
      list.appendChild(prow);
    }
    for (const sk of items) {
      const row = el("div", "item");
      row.addEventListener("click", () => { void openSkillModal(sk.name); });

      const top = el("div", "item-top");
      top.appendChild(el("div", "item-title", sk.name));
      top.appendChild(el("span", "mono-meta", (sk.files || []).length + " file(s)"));
      row.appendChild(top);
      if (sk.description) row.appendChild(el("div", "item-desc", sk.description));
      list.appendChild(row);
    }
  }
  box.appendChild(list);
}

async function loadOverview(opts) {
  const isBg = Boolean(opts && opts.background);
  if (isBg && (document.hidden || overviewInFlight)) return;
  const seq = ++overviewSeq;
  overviewInFlight = true;
  let data;
  try {
    const q = document.getElementById("searchBox").value.trim();
    const qs = new URLSearchParams();
    if (q) qs.set("q", q);
    if (sessionLimit !== 50) qs.set("sessionLimit", String(sessionLimit));
    const qStr = qs.toString();
    const url = apiUrl("/overview" + (qStr ? "?" + qStr : ""));
    const res = await fetch(url, { credentials: "same-origin" });
    if (res.status === 401) { location.reload(); return; }
    if (res.status === 403) {
      const errBody = await res.json().catch(() => ({}));
      if (seq !== overviewSeq) return;
      if (errBody && errBody.error === "access_mode_denied") {
        lastData = null;
        lastOverviewDenied = {
          code: errBody.error,
          message: errBody.message || "Remote admin data access is disabled for this cluster. Containment controls remain available above."
        };
        const chip = document.getElementById("statusChip");
        chip.textContent = "";
        chip.classList.add("warn");
        chip.appendChild(el("span", "dot warn"));
        chip.appendChild(el("span", "", "Restricted"));
        const mcpEl = document.getElementById("mcpUrlText");
        if (mcpEl) mcpEl.textContent = getMcpEndpointUrl() || "...";
        document.getElementById("nodesRow").textContent = "";
        document.getElementById("statsRow").textContent = "";
        renderList();
        return;
      }
      throw new Error(errBody && errBody.error ? errBody.error : "HTTP 403");
    }
    if (!res.ok) throw new Error("HTTP " + res.status);
    data = await res.json();
    if (seq !== overviewSeq) return;
    lastOverviewDenied = null;
    lastOverviewOkAt = Date.now();
  } catch {
    if (!isBg) showToast("Failed to refresh overview");
    return;
  } finally {
    if (seq === overviewSeq) overviewInFlight = false;
  }
  lastData = data;

  const chip = document.getElementById("statusChip");
  chip.textContent = "";
  chip.classList.toggle("warn", !data.ok);
  chip.appendChild(el("span", "dot " + (data.ok ? "ok" : "warn")));
  chip.appendChild(el("span", "", data.ok ? "OK" : data.alerts.length + " Alert(s)"));

  const alertBar = document.getElementById("alertBar");
  alertBar.textContent = "";
  if (data.alerts && data.alerts.length) {
    alertBar.appendChild(el("span", "", "Alerts: " + data.alerts.join(" · ")));
    if (BOOT.capabilities.showIncidentsArchive && data.incidents && data.incidents.totalLines > 0) {
      const actions = el("span", "alert-actions");
      const archiveIncidents = async (btn, shouldCloseModal) => {
        btn.disabled = true;
        try {
          const r = await fetch(apiUrl("/incidents/archive"), {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json", "x-nomsod-action": "1" },
            body: "{}"
          });
          if (r.status === 401) { location.reload(); return; }
          const j = await r.json().catch(() => ({}));
          if (!r.ok || !j.ok) { showToast("Archive failed: " + (j.error || r.status)); return; }
          if (shouldCloseModal) closeModal();
          showToast("incidents.log archived");
          await loadOverview();
        } catch {
          showToast("Network error");
        } finally {
          btn.disabled = false;
        }
      };
      const viewBtn = el("button", "btn btn-sm", "View");
      viewBtn.type = "button";
      viewBtn.addEventListener("click", () => {
        const inc = data.incidents;
        const bodyNodes = [];
        const meta = el("div", "muted", inc.totalLines + (inc.truncated ? "+" : "") + " entries · " + Math.round((inc.bytes || 0) / 1024) + " KB");
        bodyNodes.push(meta);
        const pre = el("pre", "code-block", (inc.recent && inc.recent.length) ? inc.recent.join("\\n") : "(no recent lines)");
        bodyNodes.push(pre);
        const archiveModalBtn = el("button", "btn btn-sm", "Archive & Clear");
        archiveModalBtn.type = "button";
        archiveModalBtn.addEventListener("click", () => archiveIncidents(archiveModalBtn, true));
        openModal("incidents.log", inc.filePath || "", [archiveModalBtn], bodyNodes);
      });
      const archiveBtn = el("button", "btn btn-sm", "Archive");
      archiveBtn.type = "button";
      archiveBtn.addEventListener("click", () => archiveIncidents(archiveBtn, false));
      actions.appendChild(viewBtn);
      actions.appendChild(archiveBtn);
      alertBar.appendChild(actions);
    }
    alertBar.classList.add("show");
  } else {
    alertBar.classList.remove("show");
  }

  document.getElementById("mcpUrlText").textContent = getMcpEndpointUrl() || "...";

  const nr = document.getElementById("nodesRow");
  nr.textContent = "";
  const invList = Array.isArray(data.deviceInventory) ? data.deviceInventory : [];
  for (const d of data.devices || []) {
    const chipBtn = el("button", "node-chip");
    chipBtn.type = "button";
    chipBtn.appendChild(el("span", "dot " + (d.online ? "ok" : "warn")));
    chipBtn.appendChild(el("span", "", d.displayName));
    const verText = d.version ? (/^\\d/.test(String(d.version)) ? "v" + d.version : String(d.version)) : "?";
    chipBtn.appendChild(el("span", "mono", verText));
    const fullItem =
      invList.find(x => d.deviceId && x.deviceId === d.deviceId) ||
      invList.find(x => x.displayName === d.displayName) ||
      d;
    chipBtn.addEventListener("click", () => openDeviceModal(fullItem));
    nr.appendChild(chipBtn);
  }

  const sr = document.getElementById("statsRow");
  sr.textContent = "";
  const inv = Array.isArray(data.deviceInventory) ? data.deviceInventory : [];
  const invOnline = inv.filter(d => d.online).length;
  const visibleMcps = BOOT.installMode === "mini"
    ? (data.upstreamMcps || []).filter(m => m && m.transport !== "stdio")
    : (data.upstreamMcps || []);
  const integrationCount = BOOT.installMode === "mini"
    ? visibleMcps.length
    : (visibleMcps.length + (data.relays || []).length);
  const stats = [
    ["Devices", invOnline + "/" + inv.length, "devices"],
    ["Sessions", data.stores.sessions.activeSessions + "/" + data.stores.sessions.totalSessions, "sessions"],
    ["Memories", String(data.stores.memories.totalMemories), "memories"],
    ["Profile", String(data.stores.profile.skillCount + (data.stores.profile.policyExists ? 1 : 0)), "skills"],
    ["Integrations", String(integrationCount), "integrations"]
  ];
  for (const [k, v, tab] of stats) {
    const b = el("button", "stat-btn");
    b.type = "button";
    b.appendChild(el("span", "k", k));
    b.appendChild(el("span", "v", v));
    if (tab) b.addEventListener("click", () => switchTab(tab));
    sr.appendChild(b);
  }

  if (isBg && isFormControlFocusedInList()) {
    deferredListRender = true;
  } else {
    clearTimeout(focusoutTimer);
    deferredListRender = false;
    renderList();
  }
}

for (const btn of document.querySelectorAll(".tab")) {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
}
const statusChipEl = document.getElementById("statusChip");
if (BOOT.capabilities.showClusterSync) {
  statusChipEl.addEventListener("click", () => { void openClusterSyncModal(); });
} else {
  statusChipEl.classList.add("static-chip");
  statusChipEl.removeAttribute("aria-haspopup");
  statusChipEl.title = BOOT.installMode === "mini" ? "Workspace status" : "Cluster status";
}
document.getElementById("refreshBtn").addEventListener("click", () => {
  void loadOverview();
  if (currentTab === "activity") {
    if (activityMode === "backups") void loadBackups();
    else void loadActivity();
  }
});
document.getElementById("copyMcpBtn").addEventListener("click", () => {
  const endpoint = getMcpEndpointUrl();
  if (endpoint) void copyText(endpoint, "MCP URL");
});
document.getElementById("openInstallTabBtn").addEventListener("click", () => switchTab("install"));
document.getElementById("cmdPaletteBtn").addEventListener("click", openCommandPalette);
document.getElementById("cmdBackdrop").addEventListener("click", (e) => {
  if (e.target === e.currentTarget) closeCommandPalette();
});
document.getElementById("cmdInput").addEventListener("input", () => {
  cmdActiveIdx = 0;
  renderCommandList();
});
document.getElementById("cmdInput").addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown") {
    e.preventDefault();
    if (cmdItems.length) { cmdActiveIdx = (cmdActiveIdx + 1) % cmdItems.length; updateCommandHighlight(); }
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    if (cmdItems.length) { cmdActiveIdx = (cmdActiveIdx - 1 + cmdItems.length) % cmdItems.length; updateCommandHighlight(); }
  } else if (e.key === "Enter") {
    e.preventDefault();
    const chosen = cmdItems[cmdActiveIdx];
    if (chosen) { closeCommandPalette(); closeModal(); chosen.run(); }
  } else if (e.key === "Escape") {
    e.preventDefault();
    closeCommandPalette();
  }
});
document.getElementById("dialogBackdrop").addEventListener("click", (e) => {
  if (e.target === e.currentTarget) closeDialog(dialogIsPrompt ? null : false);
});
document.getElementById("dialogCancelBtn").addEventListener("click", () => {
  closeDialog(dialogIsPrompt ? null : false);
});
document.getElementById("dialogConfirmBtn").addEventListener("click", () => {
  closeDialog(dialogIsPrompt ? document.getElementById("dialogInput").value : true);
});
document.getElementById("dialogInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    closeDialog(document.getElementById("dialogInput").value);
  }
});
document.getElementById("listContainer").addEventListener("focusout", () => {
  clearTimeout(focusoutTimer);
  focusoutTimer = setTimeout(() => {
    if (deferredListRender && !isFormControlFocusedInList()) {
      deferredListRender = false;
      renderList();
    }
  }, 50);
});
document.getElementById("modalBackdrop").addEventListener("click", (e) => {
  if (e.target === e.currentTarget) closeModal();
});
document.addEventListener("keydown", (e) => {
  const dialogOpen = document.getElementById("dialogBackdrop").classList.contains("open");
  const cmdOpen = document.getElementById("cmdBackdrop").classList.contains("open");
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    if (cmdOpen) closeCommandPalette();
    else if (!dialogOpen) openCommandPalette();
    return;
  }
  if (e.key === "/" && !e.isComposing && !e.metaKey && !e.ctrlKey && !e.altKey && !dialogOpen && !cmdOpen) {
    const active = document.activeElement;
    const tag = active ? (active.tagName || "").toUpperCase() : "";
    const inField = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(active && active.isContentEditable);
    if (!inField && !document.getElementById("modalBackdrop").classList.contains("open")) {
      e.preventDefault();
      openCommandPalette();
      return;
    }
  }
  if (e.key === "Escape") {
    if (dialogOpen) { closeDialog(dialogIsPrompt ? null : false); return; }
    if (cmdOpen) { closeCommandPalette(); return; }
    closeModal();
  }
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && Date.now() - lastOverviewOkAt > 3000) {
    void loadOverview({ background: true });
  }
});

let searchTimer = null;
document.getElementById("searchBox").addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    if (currentTab === "skills" || currentTab === "integrations" || currentTab === "activity" || currentTab === "devices") renderList();
    else {
      if (currentTab === "sessions") sessionLimit = 50;
      void loadOverview();
    }
  }, 220);
});

const initialMcp = getMcpEndpointUrl();
if (initialMcp) {
  document.getElementById("mcpUrlText").textContent = initialMcp;
}
loadOverview();
setInterval(() => { void loadOverview({ background: true }); }, 15000);
`;

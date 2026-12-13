export { MINI_ADMIN_CLUSTER_BAR_SCRIPT } from "../dashboard-ui/mini-admin-bar.js";

export const MINI_ADMIN_LAUNCHER_SCRIPT = `
(function () {
  function readData() {
    const node = document.getElementById("nomsodMiniData");
    if (!node || !node.textContent) return { users: [] };
    try { return JSON.parse(node.textContent); } catch { return { users: [] }; }
  }

  function mk(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  let toastTimer = null;
  function showMiniToast(msg) {
    const t = document.getElementById("toast");
    if (!t) return;
    t.textContent = String(msg);
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove("show"), 3200);
  }

  let dialogResolver = null;
  let dialogPromptMode = false;
  function closeMiniDialog(val) {
    const bd = document.getElementById("dialogBackdrop");
    if (bd) bd.classList.remove("open");
    const r = dialogResolver;
    dialogResolver = null;
    if (r) r(val);
  }

  function openMiniDialog(title, msg, isPrompt, defaultVal, confirmLabel) {
    document.getElementById("dialogTitle").textContent = title;
    document.getElementById("dialogMsg").textContent = msg;
    const wrap = document.getElementById("dialogInputWrap");
    const input = document.getElementById("dialogInput");
    dialogPromptMode = Boolean(isPrompt);
    wrap.classList.toggle("is-hidden", !dialogPromptMode);
    input.value = defaultVal || "";
    document.getElementById("dialogConfirmBtn").textContent = confirmLabel || "Confirm";
    document.getElementById("dialogBackdrop").classList.add("open");
    if (dialogPromptMode) input.focus();
    return new Promise(resolve => { dialogResolver = resolve; });
  }

  function openMiniConfirmDialog(title, msg, confirmLabel) {
    return openMiniDialog(title, msg, false, "", confirmLabel);
  }

  function openMiniPromptDialog(title, msg, defaultVal, confirmLabel) {
    return openMiniDialog(title, msg, true, defaultVal, confirmLabel);
  }

  document.getElementById("dialogCancelBtn").addEventListener("click", () => {
    closeMiniDialog(dialogPromptMode ? null : false);
  });
  document.getElementById("dialogConfirmBtn").addEventListener("click", () => {
    closeMiniDialog(dialogPromptMode ? document.getElementById("dialogInput").value : true);
  });
  document.getElementById("dialogBackdrop").addEventListener("click", (e) => {
    if (e.target === e.currentTarget) closeMiniDialog(dialogPromptMode ? null : false);
  });
  document.getElementById("dialogInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      closeMiniDialog(document.getElementById("dialogInput").value);
    }
  });

  async function adminPost(path, body) {
    const res = await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify(body || {})
    });
    if (res.status === 401) { location.reload(); return null; }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || ("HTTP " + res.status));
    }
    return data;
  }

  function badgeClass(status) {
    if (status === "active" || status === "managed") return "mini-badge mini-badge-ok";
    if (status === "revoked" || status === "disabled") return "mini-badge mini-badge-revoked";
    return "mini-badge mini-badge-warn";
  }

  let state = readData();

  async function refreshUsers() {
    const res = await fetch("/admin/api/users", { credentials: "same-origin" });
    if (res.status === 401) { location.reload(); return; }
    if (!res.ok) { showMiniToast("Failed to load users"); return; }
    const data = await res.json();
    state.users = Array.isArray(data.users) ? data.users : [];
    renderUsers();
  }

  function renderUsers() {
    const host = document.getElementById("miniUsersList");
    if (!host) return;
    host.textContent = "";
    const filterEl = document.getElementById("miniUserFilter");
    const q = filterEl ? filterEl.value.trim().toLowerCase() : "";
    const users = (state.users || []).filter(u => {
      if (!q) return true;
      const clusterHay = (u.clusters || []).map(c => c.slug + " " + c.clusterId + " " + c.displayName).join(" ");
      return (u.email + " " + u.displayName + " " + u.userId + " " + u.status + " " + clusterHay).toLowerCase().includes(q);
    });
    if (!users.length) {
      host.appendChild(mk("div", "empty", "No tenant users matched."));
      return;
    }
    for (const u of users) {
      const row = mk("div", "mini-user-row");
      const info = mk("div", "mini-user-info");

      const title = mk("div", "mini-user-title");
      const link = mk("a", "mini-crumb", u.displayName || u.email);
      link.href = "/u/" + encodeURIComponent(u.userId);
      title.appendChild(link);
      title.appendChild(mk("span", badgeClass(u.status), u.status));
      if (!u.googleSubBound) {
        title.appendChild(mk("span", "mini-badge mini-badge-warn", "unverified"));
      }
      info.appendChild(title);

      info.appendChild(mk("div", "mini-user-meta", u.email + " · " + u.userId));

      const tabs = mk("div", "mini-cluster-tabs");
      for (const c of u.clusters || []) {
        const pill = mk("a", "mini-cluster-pill", c.slug + (c.isDefault ? " ★" : "") + " (" + c.onlineDeviceCount + "/" + c.activeDeviceCount + ")");
        pill.href = "/u/" + encodeURIComponent(u.userId) + "/c/" + encodeURIComponent(c.clusterId);
        pill.title = c.clusterId + " · " + c.effectiveStatus + " · access=" + c.accessMode;
        tabs.appendChild(pill);
      }
      if (tabs.childNodes.length) info.appendChild(tabs);
      row.appendChild(info);

      const actions = mk("div", "mini-user-actions");
      const newClusterBtn = mk("button", "status-btn", "+ Workspace");
      newClusterBtn.type = "button";
      newClusterBtn.addEventListener("click", async () => {
        const slug = await openMiniPromptDialog("Create Workspace", "Slug for " + u.email + " (lowercase letters, digits, hyphens):", "", "Create");
        if (!slug || !slug.trim()) return;
        try {
          const out = await adminPost("/admin/api/users/" + encodeURIComponent(u.userId) + "/clusters", {
            slug: slug.trim().toLowerCase()
          });
          if (out && out.cluster) {
            location.href = "/u/" + encodeURIComponent(u.userId) + "/c/" + encodeURIComponent(out.cluster.clusterId);
          }
        } catch (err) {
          showMiniToast("Create workspace failed: " + err.message);
        }
      });
      actions.appendChild(newClusterBtn);

      if (u.status !== "revoked") {
        const nextStatus = u.status === "suspended" ? "active" : "suspended";
        const toggleBtn = mk("button", "status-btn", nextStatus === "suspended" ? "Suspend" : "Resume");
        toggleBtn.type = "button";
        toggleBtn.addEventListener("click", async () => {
          const reason = await openMiniPromptDialog(
            (nextStatus === "suspended" ? "Suspend" : "Resume") + " User",
            "Optional reason for " + u.email + ":",
            "",
            nextStatus === "suspended" ? "Suspend" : "Resume"
          );
          if (reason === null) return;
          try {
            await adminPost("/admin/api/users/" + encodeURIComponent(u.userId) + "/status", {
              status: nextStatus,
              reason: reason.trim() || undefined
            });
            showMiniToast("Updated user status to " + nextStatus);
            await refreshUsers();
          } catch (err) {
            showMiniToast("Failed: " + err.message);
          }
        });
        actions.appendChild(toggleBtn);

        if (u.googleSubBound) {
          const resetBtn = mk("button", "status-btn", "Reset Sub");
          resetBtn.type = "button";
          resetBtn.addEventListener("click", async () => {
            const reason = await openMiniPromptDialog(
              "Reset Google Subject",
              "Opens a 30-minute re-bind window for " + u.email + ". Enter audit reason:",
              "",
              "Reset"
            );
            if (!reason || !reason.trim()) return;
            try {
              await adminPost("/admin/api/users/" + encodeURIComponent(u.userId) + "/reset-sub", {
                reason: reason.trim(),
                rebindTtlMinutes: 30
              });
              showMiniToast("Google sub reset; 30-minute re-bind window open");
              await refreshUsers();
            } catch (err) {
              showMiniToast("Reset failed: " + err.message);
            }
          });
          actions.appendChild(resetBtn);
        } else {
          const delBtn = mk("button", "status-btn status-btn-reopen", "Delete Invite");
          delBtn.type = "button";
          delBtn.addEventListener("click", async () => {
            const ok = await openMiniConfirmDialog("Delete Unverified Invite", "Remove pending invite for " + u.email + "?", "Delete");
            if (!ok) return;
            try {
              await adminPost("/admin/api/users/" + encodeURIComponent(u.userId) + "/delete-invite", {});
              showMiniToast("Invite deleted");
              await refreshUsers();
            } catch (err) {
              showMiniToast("Delete failed: " + err.message);
            }
          });
          actions.appendChild(delBtn);
        }

        const revokeBtn = mk("button", "status-btn status-btn-reopen", "Revoke");
        revokeBtn.type = "button";
        revokeBtn.addEventListener("click", async () => {
          const ok = await openMiniConfirmDialog("Revoke User", "Permanently revoke " + u.email + " and disconnect all devices?", "Revoke");
          if (!ok) return;
          try {
            await adminPost("/admin/api/users/" + encodeURIComponent(u.userId) + "/status", {
              status: "revoked",
              reason: "revoked_via_admin_ui"
            });
            showMiniToast("User revoked");
            await refreshUsers();
          } catch (err) {
            showMiniToast("Revoke failed: " + err.message);
          }
        });
        actions.appendChild(revokeBtn);
      }

      row.appendChild(actions);
      host.appendChild(row);
    }
  }

  const inviteForm = document.getElementById("miniInviteForm");
  if (inviteForm) {
    inviteForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const email = document.getElementById("inviteEmail").value.trim();
      const displayName = document.getElementById("inviteName").value.trim();
      const initialSlug = document.getElementById("inviteSlug").value.trim().toLowerCase();
      const hintBox = document.getElementById("inviteHint");
      if (hintBox) { hintBox.textContent = ""; hintBox.classList.add("is-hidden"); }
      try {
        const out = await adminPost("/admin/api/users/invite", { email, displayName, initialSlug });
        if (!out) return;
        inviteForm.reset();
        if (hintBox && Array.isArray(out.gmailDuplicateEmails) && out.gmailDuplicateEmails.length > 0) {
          hintBox.textContent = "Note: possible Gmail canonical duplicate with " + out.gmailDuplicateEmails.join(", ");
          hintBox.classList.remove("is-hidden");
        }
        showMiniToast("Invited " + email);
        await refreshUsers();
      } catch (err) {
        showMiniToast("Invite failed: " + err.message);
      }
    });
  }

  const filterEl = document.getElementById("miniUserFilter");
  if (filterEl) filterEl.addEventListener("input", renderUsers);
  renderUsers();
})();
`;

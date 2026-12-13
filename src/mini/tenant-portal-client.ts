export const MINI_PORTAL_CLUSTER_BAR_SCRIPT = `
(function () {
  const node = document.getElementById("nomsodMiniData");
  if (!node || !node.textContent) return;
  let meta;
  try { meta = JSON.parse(node.textContent); } catch { return; }
  const clusterBase = BOOT.apiBase;

  async function postJson(url, body) {
    const res = await fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify(body || {})
    });
    if (res.status === 401) { location.reload(); return null; }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
    return data;
  }

  const byId = id => document.getElementById(id);

  const defaultBtn = byId("miniPortalSetDefaultBtn");
  if (defaultBtn) {
    defaultBtn.addEventListener("click", async () => {
      defaultBtn.disabled = true;
      try {
        await postJson(clusterBase + "/default", {});
        location.reload();
      } catch (err) {
        showToast("Failed to set default workspace: " + err.message);
        defaultBtn.disabled = false;
      }
    });
  }

  const modeSel = byId("miniPortalAccessSelect");
  const hoursSel = byId("miniPortalHoursSelect");
  const applyBtn = byId("miniPortalAccessApplyBtn");
  if (modeSel && hoursSel) {
    const syncHours = () => {
      hoursSel.classList.toggle("is-hidden", modeSel.value !== "on-demand");
    };
    modeSel.addEventListener("change", syncHours);
    syncHours();
  }
  if (modeSel && applyBtn) {
    applyBtn.addEventListener("click", async () => {
      const mode = modeSel.value;
      const body = mode === "on-demand"
        ? { accessMode: "on-demand", ttlHours: Number(hoursSel ? hoursSel.value : 4) || 4 }
        : { accessMode: mode };
      const ok = await showConfirmDialog({
        title: "Update Remote Admin Access",
        message: "Set remote admin access for " + meta.cluster.slug + " to " + mode + (body.ttlHours ? " (" + body.ttlHours + "h)" : "") + "?",
        confirmLabel: "Save"
      });
      if (!ok) return;
      try {
        await postJson(clusterBase + "/access-mode", body);
        location.reload();
      } catch (err) {
        showToast("Update failed: " + err.message);
      }
    });
  }

  const exportBtn = byId("miniPortalExportBtn");
  if (exportBtn) {
    exportBtn.addEventListener("click", () => { void triggerClusterExport(exportBtn); });
  }

  const auditBtn = byId("miniPortalAuditBtn");
  if (auditBtn) {
    auditBtn.addEventListener("click", async () => {
      try {
        const res = await fetch(clusterBase + "/owner-audit?limit=100", { credentials: "same-origin" });
        if (res.status === 401) { location.reload(); return; }
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
        const events = Array.isArray(data.events) ? data.events : [];
        const nodes = [];
        if (!events.length) {
          nodes.push(el("div", "empty", "No admin access events recorded yet."));
        } else {
          for (const ev of events.slice().reverse()) {
            const card = el("div", "mini-audit-item");
            const top = el("div", "item-top");
            top.appendChild(el("span", "item-title", ev.event || "event"));
            top.appendChild(el("span", "mini-badge", ev.outcome || "ok"));
            card.appendChild(top);
            const parts = [];
            if (ev.tsMs) parts.push(new Date(ev.tsMs).toISOString());
            if (ev.claimedActorEmail) parts.push(ev.claimedActorEmail);
            else if (ev.actorId) parts.push(ev.actorId);
            if (ev.reason) parts.push("reason=" + ev.reason);
            card.appendChild(el("div", "cp-meta", parts.join(" · ")));
            nodes.push(card);
          }
        }
        openModal("Admin Access Audit", meta.cluster.slug + " · " + meta.cluster.clusterId, [], nodes);
      } catch (err) {
        showToast("Failed to load audit log: " + err.message);
      }
    });
  }
})();
`;

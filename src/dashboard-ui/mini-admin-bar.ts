import type { IncomingMessage } from "node:http";
import type { MiniClusterRecord } from "../shared/mini-types.js";
import { escapeHtml } from "./html.js";

function readBoundedFormText(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        settled = true;
        req.destroy();
        reject(new Error("payload_too_large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", err => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

export async function readFormTicketId(req: IncomingMessage, maxBytes = 4096): Promise<string | null> {
  const rawCt = String(req.headers["content-type"] || "")
    .split(";")[0]
    ?.trim()
    .toLowerCase();
  if (rawCt !== "application/x-www-form-urlencoded") {
    return null;
  }
  const body = await readBoundedFormText(req, maxBytes);
  const params = new URLSearchParams(body);
  const ticketId = params.get("ticketId")?.trim() ?? "";
  if (!ticketId || ticketId.length > 128) return null;
  return ticketId;
}

export function statusBadgeClass(status: string): string {
  if (status === "active" || status === "managed") return "mini-badge mini-badge-ok";
  if (status === "revoked" || status === "disabled") return "mini-badge mini-badge-revoked";
  return "mini-badge mini-badge-warn";
}

export function renderClusterSwitcherStrip(opts: {
  breadcrumbHtml: string;
  clusters: readonly Pick<MiniClusterRecord, "clusterId" | "slug" | "status">[];
  activeClusterId: string;
  defaultClusterId: string | null;
  buildHref: (clusterId: string) => string;
  rightHtml?: string;
}): string {
  const pills = opts.clusters
    .filter(c => c.status !== "revoked" || c.clusterId === opts.activeClusterId)
    .map(c => {
      const isActive = c.clusterId === opts.activeClusterId;
      const isDefault = c.clusterId === opts.defaultClusterId;
      const suffix = isDefault ? " ★" : "";
      const revokedNote = c.status === "revoked" ? " (revoked)" : c.status === "suspended" ? " (paused)" : "";
      const cls = `mini-cluster-pill${isActive ? " active" : ""}`;
      return `<a class="${cls}" href="${escapeHtml(opts.buildHref(c.clusterId))}">${escapeHtml(c.slug)}${escapeHtml(suffix)}${escapeHtml(revokedNote)}</a>`;
    })
    .join("");

  return `<nav class="mini-strip" aria-label="Workspace navigation">
    <div class="mini-strip-left">
      ${opts.breadcrumbHtml}
      <div class="mini-cluster-tabs">${pills}</div>
    </div>
    ${opts.rightHtml ? `<div class="mini-strip-right">${opts.rightHtml}</div>` : ""}
  </nav>`;
}

export function renderMiniAdminBarHtml(
  user: { email: string },
  cluster: {
    clusterId: string;
    slug: string;
    status: MiniClusterRecord["status"];
    accessMode: MiniClusterRecord["accessMode"];
    onDemandGrantExpiresAtMs?: number | null;
  },
  effectiveStatus: string,
  nowMs: number
): string {
  const isRevoked = cluster.status === "revoked";
  const dataAllowed =
    cluster.accessMode === "managed" ||
    (cluster.accessMode === "on-demand" &&
      typeof cluster.onDemandGrantExpiresAtMs === "number" &&
      nowMs < cluster.onDemandGrantExpiresAtMs);
  const accessLabel =
    cluster.accessMode === "on-demand" && cluster.onDemandGrantExpiresAtMs
      ? `on-demand until ${new Date(cluster.onDemandGrantExpiresAtMs).toISOString().slice(0, 16)}Z`
      : cluster.accessMode;

  let downgradeHtml = "";
  if (!isRevoked && cluster.accessMode !== "disabled") {
    const opts: string[] = [];
    if (cluster.accessMode === "managed") {
      opts.push(`<option value="on-demand:4">Downgrade: on-demand (4h)</option>`);
      opts.push(`<option value="on-demand:1">Downgrade: on-demand (1h)</option>`);
    } else if (cluster.onDemandGrantExpiresAtMs && cluster.onDemandGrantExpiresAtMs - nowMs > 3_600_000) {
      opts.push(`<option value="on-demand:1">Shorten: on-demand (1h)</option>`);
    }
    opts.push(`<option value="disabled">Downgrade: disabled</option>`);
    downgradeHtml = `<select id="miniAdminAccessSelect" class="mini-select" aria-label="Downgrade admin access mode">${opts.join("")}</select>
      <button id="miniAdminAccessApplyBtn" type="button" class="status-btn">Apply</button>`;
  }

  return `<section class="mini-bar" id="miniAdminBar" aria-label="Admin containment controls">
    <div class="mini-bar-meta">
      <!--email_off--><span class="mini-mono">${escapeHtml(user.email)}</span><!--/email_off-->
      <span class="${statusBadgeClass(effectiveStatus)}">${escapeHtml(effectiveStatus)}</span>
      <span class="${statusBadgeClass(dataAllowed ? cluster.accessMode : "disabled")}">access: ${escapeHtml(accessLabel)}</span>
      <span class="mini-mono">${escapeHtml(cluster.clusterId)}</span>
    </div>
    <div class="mini-bar-actions">
      <button id="miniAdminNewClusterBtn" type="button" class="status-btn">+ Workspace</button>
      <button id="miniAdminQuotasBtn" type="button" class="status-btn">Quotas</button>
      ${
        !isRevoked
          ? `<button id="miniAdminClusterStatusBtn" type="button" class="status-btn">${cluster.status === "suspended" ? "Resume" : "Suspend"}</button>
             <button id="miniAdminClusterRevokeBtn" type="button" class="status-btn status-btn-reopen">Revoke</button>`
          : ""
      }
      ${downgradeHtml}
      ${
        dataAllowed && !isRevoked
          ? `<button id="miniAdminExportBtn" type="button" class="status-btn">Export .tar.gz</button>`
          : ""
      }
    </div>
  </section>`;
}

export const MINI_ADMIN_CLUSTER_BAR_SCRIPT = `
(function () {
  const node = document.getElementById("nomsodMiniData");
  if (!node || !node.textContent) return;
  let meta;
  try { meta = JSON.parse(node.textContent); } catch { return; }
  const isRelPath = v => typeof v === "string" && v.startsWith("/") && !v.startsWith("//") && !v.includes("..");
  const userBase = isRelPath(meta.userApiBase)
    ? meta.userApiBase
    : "/admin/api/users/" + encodeURIComponent(meta.user.userId);
  const clusterUrlPrefix = isRelPath(meta.clusterUrlPrefix)
    ? meta.clusterUrlPrefix
    : "/u/" + encodeURIComponent(meta.user.userId) + "/c/";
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

  const toggleClusterBtn = byId("miniAdminClusterStatusBtn");
  if (toggleClusterBtn) {
    toggleClusterBtn.addEventListener("click", async () => {
      const next = meta.cluster.status === "suspended" ? "active" : "suspended";
      const label = next === "suspended" ? "Suspend" : "Resume";
      const reason = await showPromptDialog({
        title: label + " Workspace",
        message: "Optional reason for " + meta.cluster.slug + ":",
        defaultValue: "",
        confirmLabel: label
      });
      if (reason === null) return;
      try {
        await postJson(clusterBase + "/status", { status: next, reason: reason.trim() || undefined });
        location.reload();
      } catch (err) {
        showToast("Update failed: " + err.message);
      }
    });
  }

  const revokeClusterBtn = byId("miniAdminClusterRevokeBtn");
  if (revokeClusterBtn) {
    revokeClusterBtn.addEventListener("click", async () => {
      const ok = await showConfirmDialog({
        title: "Revoke Workspace",
        message: "Permanently revoke workspace " + meta.cluster.slug + " and disconnect its devices?",
        confirmLabel: "Revoke"
      });
      if (!ok) return;
      try {
        await postJson(clusterBase + "/status", { status: "revoked", reason: "revoked_via_admin_ui" });
        location.reload();
      } catch (err) {
        showToast("Revoke failed: " + err.message);
      }
    });
  }

  const newClusterBtn = byId("miniAdminNewClusterBtn");
  if (newClusterBtn) {
    newClusterBtn.addEventListener("click", async () => {
      const slug = await showPromptDialog({
        title: "Create Workspace",
        message: "Slug for " + meta.user.email + " (lowercase letters, digits, hyphens):",
        defaultValue: "",
        confirmLabel: "Create"
      });
      if (!slug || !slug.trim()) return;
      try {
        const out = await postJson(userBase + "/clusters", { slug: slug.trim().toLowerCase() });
        if (out && out.cluster) {
          location.href = clusterUrlPrefix + encodeURIComponent(out.cluster.clusterId);
        }
      } catch (err) {
        showToast("Create failed: " + err.message);
      }
    });
  }

  const quotasBtn = byId("miniAdminQuotasBtn");
  if (quotasBtn) {
    quotasBtn.addEventListener("click", async () => {
      const q = meta.cluster.quotas || {};
      const current = [q.maxDevices ?? 5, q.maxStorageBytes ?? 536870912, q.maxFiles ?? 5000].join(",");
      const raw = await showPromptDialog({
        title: "Edit Quotas",
        message: "Enter maxDevices,maxStorageBytes,maxFiles:",
        defaultValue: current,
        confirmLabel: "Save"
      });
      if (!raw) return;
      const parts = raw.split(",").map(s => Number(s.trim()));
      if (parts.length !== 3 || parts.some(n => !Number.isInteger(n) || n <= 0)) {
        showToast("Enter three positive integers separated by commas");
        return;
      }
      try {
        await postJson(clusterBase + "/quotas", {
          maxDevices: parts[0],
          maxStorageBytes: parts[1],
          maxFiles: parts[2]
        });
        location.reload();
      } catch (err) {
        showToast("Quota update failed: " + err.message);
      }
    });
  }

  const accessBtn = byId("miniAdminAccessApplyBtn");
  const accessSel = byId("miniAdminAccessSelect");
  if (accessBtn && accessSel) {
    accessBtn.addEventListener("click", async () => {
      const val = accessSel.value;
      const body = val === "disabled"
        ? { accessMode: "disabled" }
        : { accessMode: "on-demand", ttlHours: Number(val.replace("on-demand:", "")) || 1 };
      const ok = await showConfirmDialog({
        title: "Downgrade Access Mode",
        message: "Apply " + body.accessMode + "? Only the workspace owner can re-enable broader access.",
        confirmLabel: "Apply"
      });
      if (!ok) return;
      try {
        await postJson(clusterBase + "/access-mode", body);
        location.reload();
      } catch (err) {
        showToast("Access mode update failed: " + err.message);
      }
    });
  }

  const exportBtn = byId("miniAdminExportBtn");
  if (exportBtn) {
    exportBtn.addEventListener("click", () => { void triggerClusterExport(exportBtn); });
  }
})();
`;

export const DASHBOARD_CLIENT_CORE_SCRIPT = `
const DEFAULT_BOOT_CAPABILITIES = {
  showMain: true,
  showWorkers: true,
  showClusterSync: true,
  showSshMesh: true,
  showSshTargets: true,
  showSupportGuests: true,
  showIncidentsArchive: true,
  canEnrollDevice: true,
  canRevokeDevice: false,
  canExportCluster: false,
  canUpgradeAccessMode: false,
  canDowngradeAccessMode: false
};

function isSafeRelativeApiPath(value) {
  return (
    typeof value === "string" &&
    value.startsWith("/") &&
    !value.startsWith("//") &&
    !value.includes("..") &&
    !value.includes("\\\\")
  );
}

function readBootConfig() {
  const fallbackBase = "/dashboard" + "/api";
  const fallback = {
    surface: "main",
    apiBase: fallbackBase,
    loginUrl: "/dashboard/login",
    logoutUrl: "/dashboard/logout",
    installMode: "main",
    agentDownloadReady: true,
    miniPublicBaseUrl: "",
    adminMiniPublicBaseUrl: "",
    mcpUrl: "",
    userId: "",
    clusterId: "",
    capabilities: { ...DEFAULT_BOOT_CAPABILITIES }
  };
  const node = typeof document !== "undefined" ? document.getElementById("nomsodBoot") : null;
  if (!node || !node.textContent) return fallback;
  try {
    const raw = JSON.parse(node.textContent);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fallback;
    const rawBase = typeof raw.apiBase === "string" ? raw.apiBase.replace(/\\/+$/, "") : "";
    const caps = raw.capabilities && typeof raw.capabilities === "object" ? raw.capabilities : {};
    const mergedCaps = { ...DEFAULT_BOOT_CAPABILITIES };
    for (const key of Object.keys(DEFAULT_BOOT_CAPABILITIES)) {
      if (typeof caps[key] === "boolean") mergedCaps[key] = caps[key];
    }
    return {
      surface: typeof raw.surface === "string" ? raw.surface : "main",
      apiBase: isSafeRelativeApiPath(rawBase) ? rawBase : fallbackBase,
      loginUrl: isSafeRelativeApiPath(raw.loginUrl) ? raw.loginUrl : fallback.loginUrl,
      logoutUrl: isSafeRelativeApiPath(raw.logoutUrl) ? raw.logoutUrl : fallback.logoutUrl,
      installMode: raw.installMode === "mini" ? "mini" : "main",
      agentDownloadReady: typeof raw.agentDownloadReady === "boolean" ? raw.agentDownloadReady : true,
      miniPublicBaseUrl: typeof raw.miniPublicBaseUrl === "string" ? raw.miniPublicBaseUrl.replace(/\\/+$/, "") : "",
      adminMiniPublicBaseUrl: typeof raw.adminMiniPublicBaseUrl === "string" ? raw.adminMiniPublicBaseUrl.replace(/\\/+$/, "") : "",
      mcpUrl: typeof raw.mcpUrl === "string" ? raw.mcpUrl : "",
      userId: typeof raw.userId === "string" ? raw.userId : "",
      clusterId: typeof raw.clusterId === "string" ? raw.clusterId : "",
      capabilities: mergedCaps
    };
  } catch {
    return fallback;
  }
}

const BOOT = readBootConfig();

function apiUrl(subPath) {
  if (!isSafeRelativeApiPath(subPath)) {
    throw new Error("Unsafe API path");
  }
  return BOOT.apiBase + subPath;
}

function getMcpEndpointUrl() {
  if (BOOT.mcpUrl && /^https?:\\/\\//i.test(BOOT.mcpUrl)) {
    return BOOT.mcpUrl;
  }
  if (BOOT.installMode === "mini") {
    const miniBase = BOOT.miniPublicBaseUrl || "";
    if (miniBase) {
      return BOOT.clusterId ? (miniBase + "/c/" + encodeURIComponent(BOOT.clusterId) + "/mcp") : (miniBase + "/mcp");
    }
    return "";
  }
  const base = (lastData && lastData.publicBaseUrl) || location.origin;
  return base.replace(/\\/+$/, "") + "/mcp";
}

let currentTab = "sessions";
let lastData = null;
let sessionLimit = 50;
let lastOverviewDenied = null;
let activityData = null;
let backupsData = null;
let activityMode = "all"; // "all" | "errors" | "backups"
let activityReqId = "";
let deviceFilter = "all"; // "all" | "online" | "offline"
let integrationFilter = "all"; // "all" | "mcp" | "relay"
const busySessions = new Set();
let activeModalSessionId = null;
let toastTimer = null;
let lastEnroll = { windows: null, macos: null };
let lastMiniEnroll = null;
let lastMiniEnrollLabel = "";
let lastSupportInvite = null;
let sshFormState = { label: "", host: "", username: "", port: "22", platform: "linux", viaNode: "" };
let lastSshRegistered = null;
let lastSupportLabel = "";
let lastSupportMode = "permanent";
let deferredListRender = false;
let overviewSeq = 0;
let overviewInFlight = false;
let lastOverviewOkAt = 0;
let focusoutTimer = null;
let dialogResolve = null;
let dialogIsPrompt = false;
let cmdItems = [];
let cmdActiveIdx = 0;

function isFormControlFocusedInList() {
  const box = document.getElementById("listContainer");
  const active = document.activeElement;
  if (!box || !active || !box.contains(active)) return false;
  const tag = (active.tagName || "").toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(active.isContentEditable);
}

function closeDialog(result) {
  const bd = document.getElementById("dialogBackdrop");
  bd.classList.remove("open");
  const resolve = dialogResolve;
  dialogResolve = null;
  dialogIsPrompt = false;
  if (resolve) resolve(result);
}

function showConfirmDialog(opts) {
  if (dialogResolve) closeDialog(dialogIsPrompt ? null : false);
  return new Promise((resolve) => {
    dialogResolve = resolve;
    dialogIsPrompt = false;
    document.getElementById("dialogTitle").textContent = opts.title || "Confirm";
    document.getElementById("dialogMsg").textContent = opts.message || "";
    document.getElementById("dialogInputWrap").style.display = "none";
    const okBtn = document.getElementById("dialogConfirmBtn");
    okBtn.textContent = opts.confirmLabel || "Confirm";
    document.getElementById("dialogBackdrop").classList.add("open");
    okBtn.focus();
  });
}

function showPromptDialog(opts) {
  if (dialogResolve) closeDialog(dialogIsPrompt ? null : false);
  return new Promise((resolve) => {
    dialogResolve = resolve;
    dialogIsPrompt = true;
    document.getElementById("dialogTitle").textContent = opts.title || "Input";
    document.getElementById("dialogMsg").textContent = opts.message || "";
    const wrap = document.getElementById("dialogInputWrap");
    const inp = document.getElementById("dialogInput");
    wrap.style.display = "block";
    inp.value = opts.defaultValue || "";
    inp.placeholder = opts.placeholder || "";
    document.getElementById("dialogConfirmBtn").textContent = opts.confirmLabel || "Save";
    document.getElementById("dialogBackdrop").classList.add("open");
    inp.focus();
    inp.select();
  });
}

function buildCommandItems() {
  const items = [
    { label: "Switch to Sessions", sub: "Tab", run: () => switchTab("sessions") },
    { label: "Switch to Devices", sub: "Tab", run: () => switchTab("devices") },
    { label: "Switch to Memories", sub: "Tab", run: () => switchTab("memories") },
    { label: "Switch to Profile & Skills", sub: "Tab", run: () => switchTab("skills") },
    { label: "Switch to Integrations", sub: "Tab", run: () => switchTab("integrations") },
    { label: "Switch to Activity & Backups", sub: "Tab", run: () => switchTab("activity") },
    { label: "Switch to Install & MCP URLs", sub: "Tab", run: () => switchTab("install") }
  ];
  if (BOOT.capabilities.showClusterSync) {
    items.push({
      label: "Cluster Sync & Release Cockpit",
      sub: "Action",
      run: () => { void openClusterSyncModal(); }
    });
  }
  items.push(
    { label: "Refresh Cluster Overview", sub: "Action", run: () => { void loadOverview(); } },
    { label: "Copy MCP Endpoint URL", sub: "Action", run: () => { const u = getMcpEndpointUrl(); if (u) void copyText(u, "MCP URL"); } },
    { label: "Open Global Policy (AGENTS.md)", sub: "Profile", run: () => { void openPolicyModal(); } }
  );
  if (BOOT.capabilities.canExportCluster) {
    items.push({
      label: "Download Cluster Archive (.tar.gz)",
      sub: "Action",
      run: () => { void triggerClusterExport(null); }
    });
  }
  if (lastData) {
    for (const d of (lastData.deviceInventory || lastData.devices || []).slice(0, 20)) {
      items.push({
        label: d.displayName || d.deviceId,
        sub: "Device · " + (d.online ? "ONLINE" : "OFFLINE"),
        run: () => openDeviceModal(d)
      });
    }
    for (const s of (lastData.sessions || []).slice(0, 20)) {
      items.push({
        label: s.title || s.sessionId,
        sub: "Session · " + (s.status || "active"),
        run: () => { void openSessionModal(s.sessionId); }
      });
    }
    for (const m of (lastData.memories || []).slice(0, 20)) {
      items.push({
        label: m.title || m.memoryId,
        sub: "Memory · " + (m.category || "note"),
        run: () => { void openMemoryModal(m.memoryId); }
      });
    }
    for (const sk of (lastData.skills || []).slice(0, 20)) {
      items.push({
        label: sk.name,
        sub: "Skill",
        run: () => { void openSkillModal(sk.name); }
      });
    }
  }
  return items;
}

function renderCommandList() {
  const q = (document.getElementById("cmdInput").value || "").trim().toLowerCase();
  const all = buildCommandItems();
  cmdItems = q
    ? all.filter(it => it.label.toLowerCase().includes(q) || it.sub.toLowerCase().includes(q))
    : all.slice(0, 14);
  if (cmdActiveIdx >= cmdItems.length) cmdActiveIdx = 0;
  const listEl = document.getElementById("cmdList");
  listEl.innerHTML = "";
  if (cmdItems.length === 0) {
    listEl.appendChild(el("div", "empty", "No matching commands or items."));
    return;
  }
  cmdItems.forEach((it, idx) => {
    const btn = el("button", "cmd-item" + (idx === cmdActiveIdx ? " active" : ""));
    btn.type = "button";
    btn.appendChild(el("span", "", it.label));
    btn.appendChild(el("span", "cmd-item-sub", it.sub));
    btn.addEventListener("mouseenter", () => { cmdActiveIdx = idx; updateCommandHighlight(); });
    btn.addEventListener("click", () => { closeCommandPalette(); closeModal(); it.run(); });
    listEl.appendChild(btn);
  });
}

function updateCommandHighlight() {
  const btns = document.querySelectorAll("#cmdList .cmd-item");
  btns.forEach((b, i) => {
    b.classList.toggle("active", i === cmdActiveIdx);
    if (i === cmdActiveIdx) b.scrollIntoView({ block: "nearest" });
  });
}

function openCommandPalette() {
  cmdActiveIdx = 0;
  const inp = document.getElementById("cmdInput");
  inp.value = "";
  document.getElementById("cmdBackdrop").classList.add("open");
  renderCommandList();
  inp.focus();
}

function closeCommandPalette() {
  document.getElementById("cmdBackdrop").classList.remove("open");
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function fmtTime(ms) {
  if (!ms) return "-";
  try { return new Date(ms).toLocaleString(); } catch { return "-"; }
}

function fmtShortTime(ms) {
  if (!ms) return "-";
  try {
    const d = new Date(ms);
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + " " +
      d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  } catch { return "-"; }
}

function fmtRelativeTime(isoOrMs) {
  if (!isoOrMs) return "never";
  const ms = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ms)) return "-";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return diffMin + "m ago";
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return diffHr + "h ago";
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return diffDay + "d ago";
  return Math.floor(diffDay / 30) + "mo ago";
}

function showToast(message, undoFn) {
  const toast = document.getElementById("toast");
  toast.innerHTML = "";
  toast.appendChild(el("span", "", message));
  if (typeof undoFn === "function") {
    const btn = el("button", "", "Undo");
    btn.type = "button";
    btn.addEventListener("click", () => {
      toast.classList.remove("show");
      clearTimeout(toastTimer);
      undoFn();
    });
    toast.appendChild(btn);
  }
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 5500);
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    showToast("Copied " + (label || "to clipboard"));
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); showToast("Copied " + (label || "to clipboard")); }
    catch { showToast("Copy failed"); }
    document.body.removeChild(ta);
  }
}

function switchTab(tab) {
  clearTimeout(focusoutTimer);
  deferredListRender = false;
  currentTab = tab;
  for (const b of document.querySelectorAll(".tab")) {
    b.classList.toggle("active", b.dataset.tab === tab);
  }
  document.getElementById("searchBox").style.display = tab === "install" ? "none" : "";
  if (tab === "activity") {
    if (activityMode === "backups") void loadBackups();
    else void loadActivity();
    return;
  }
  renderList();
}

function openModal(title, sub, actions, bodyNodes) {
  document.getElementById("modalTitle").textContent = title || "";
  document.getElementById("modalSub").textContent = sub || "";
  const actEl = document.getElementById("modalActions");
  actEl.innerHTML = "";
  for (const a of actions || []) actEl.appendChild(a);
  const closeBtn = el("button", "btn-ghost", "Close");
  closeBtn.type = "button";
  closeBtn.addEventListener("click", closeModal);
  actEl.appendChild(closeBtn);
  const bodyEl = document.getElementById("modalBody");
  bodyEl.innerHTML = "";
  for (const n of bodyNodes || []) bodyEl.appendChild(n);
  document.getElementById("modalBackdrop").classList.add("open");
}

function closeModal() {
  activeModalSessionId = null;
  document.getElementById("modalBackdrop").classList.remove("open");
}

`;

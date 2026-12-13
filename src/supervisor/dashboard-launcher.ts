import http from "node:http";
import { URL } from "node:url";
import { escapeHtml, renderMiniShellPage } from "./dashboard-html.js";

const DEFAULT_WORKERS_PROBE_TIMEOUT_MS = 1_200;
const DEFAULT_NEGATIVE_CACHE_MS = 10_000;
const DEFAULT_POSITIVE_CACHE_MS = 5_000;
const ALLOWED_MAIN_NEXT_RE = /^\/(?:|main|dashboard|mini(?:\/.*)?|workers(?:\/.*)?)$/;
const FORBIDDEN_NEXT_QUERY_KEYS = new Set(["ticketid", "token", "code", "state", "secret"]);

export interface WorkersHealthSample {
  online: boolean;
  readyAccounts: number;
  idleAccounts: number;
}

export type WorkersHealthProbeFn = (
  targetUrl: string,
  workersToken: string,
  signal: AbortSignal
) => Promise<WorkersHealthSample>;

export interface WorkersLauncherStatus {
  state: "ok" | "offline" | "unconfigured";
  readyAccounts: number;
  idleAccounts: number;
  onlineTargets: number;
  candidateCount: number;
  checkedAtMs: number;
  cached?: boolean;
}

/**
 * Validates a relative post-login `?next=` destination for the Main console.
 * Falls back strictly to `"/"` on absolute/protocol-relative URLs, backslashes,
 * control characters, disallowed paths, or query parameters carrying tokens.
 */
export function sanitizeMainNextPath(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "/";
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(trimmed) ||
    trimmed.length > 512
  ) {
    return "/";
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed, "https://nomsod.local");
  } catch {
    return "/";
  }
  if (parsed.origin !== "https://nomsod.local") return "/";
  if (!ALLOWED_MAIN_NEXT_RE.test(parsed.pathname)) return "/";
  for (const key of parsed.searchParams.keys()) {
    if (FORBIDDEN_NEXT_QUERY_KEYS.has(key.toLowerCase())) {
      return "/";
    }
  }
  return `${parsed.pathname}${parsed.search}`;
}

export function probeWorkersHealthWithSignal(
  targetUrl: string,
  workersToken: string,
  signal: AbortSignal
): Promise<WorkersHealthSample> {
  return new Promise(resolve => {
    if (signal.aborted) {
      resolve({ online: false, readyAccounts: 0, idleAccounts: 0 });
      return;
    }
    let settled = false;
    let req: http.ClientRequest | undefined;
    const finish = (online: boolean, readyAccounts = 0, idleAccounts = 0) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve({ online, readyAccounts, idleAccounts });
    };
    const onAbort = () => {
      req?.destroy();
      finish(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const base = new URL(targetUrl);
      const headers: Record<string, string> = {};
      if (workersToken) headers["x-workers-token"] = workersToken;
      req = http.get(
        {
          hostname: base.hostname,
          port: base.port || 80,
          path: "/api/health",
          headers
        },
        res => {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on("data", chunk => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
            total += buf.byteLength;
            if (total > 65_536) {
              res.destroy();
              finish(false);
              return;
            }
            chunks.push(buf);
          });
          res.once("end", () => {
            if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
              finish(false);
              return;
            }
            try {
              const parsed = JSON.parse(Buffer.concat(chunks, total).toString("utf8")) as {
                ok?: unknown;
                readyAccounts?: unknown;
                idleAccounts?: unknown;
              };
              finish(
                parsed.ok !== false,
                typeof parsed.readyAccounts === "number" ? parsed.readyAccounts : 0,
                typeof parsed.idleAccounts === "number" ? parsed.idleAccounts : 0
              );
            } catch {
              finish(true, 0, 0);
            }
          });
          res.once("error", () => finish(false));
        }
      );
      req.once("error", () => finish(false));
    } catch {
      finish(false);
    }
  });
}

/**
 * Concurrently probes ranked Workers candidates under a single wall-clock
 * `AbortSignal.timeout(1_200)` deadline with single-flight deduplication and a
 * 10-second negative cache so the Home Launcher stays responsive when Workers is offline.
 */
export class WorkersLauncherProbeCache {
  private readonly timeoutMs: number;
  private readonly positiveCacheMs: number;
  private readonly negativeCacheMs: number;
  private readonly probeFn: WorkersHealthProbeFn;
  private readonly now: () => number;

  private cached: { key: string; expiresAtMs: number; status: WorkersLauncherStatus } | null = null;
  private inFlight: { key: string; promise: Promise<WorkersLauncherStatus> } | null = null;

  constructor(options?: {
    timeoutMs?: number;
    positiveCacheMs?: number;
    negativeCacheMs?: number;
    probeFn?: WorkersHealthProbeFn;
    now?: () => number;
  }) {
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_WORKERS_PROBE_TIMEOUT_MS;
    this.positiveCacheMs = options?.positiveCacheMs ?? DEFAULT_POSITIVE_CACHE_MS;
    this.negativeCacheMs = options?.negativeCacheMs ?? DEFAULT_NEGATIVE_CACHE_MS;
    this.probeFn = options?.probeFn ?? probeWorkersHealthWithSignal;
    this.now = options?.now ?? (() => Date.now());
  }

  async probe(candidates: readonly string[], workersToken: string): Promise<WorkersLauncherStatus> {
    const nowMs = this.now();
    if (candidates.length === 0) {
      return {
        state: "unconfigured",
        readyAccounts: 0,
        idleAccounts: 0,
        onlineTargets: 0,
        candidateCount: 0,
        checkedAtMs: nowMs
      };
    }
    const key = candidates.join("|");
    if (this.cached && this.cached.key === key && this.cached.expiresAtMs > nowMs) {
      return { ...this.cached.status, cached: true };
    }
    if (this.inFlight && this.inFlight.key === key) {
      return this.inFlight.promise;
    }

    const promise = (async (): Promise<WorkersLauncherStatus> => {
      const signal = AbortSignal.timeout(this.timeoutMs);
      const hardCap = new Promise<WorkersHealthSample>(resolve => {
        const onAbort = () => resolve({ online: false, readyAccounts: 0, idleAccounts: 0 });
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      });

      const samples = await Promise.all(
        candidates.map(async (url, order) => {
          const sample = await Promise.race([
            this.probeFn(url, workersToken, signal).catch(() => ({
              online: false,
              readyAccounts: 0,
              idleAccounts: 0
            })),
            hardCap
          ]);
          const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(url);
          return { url, order, isLocal, ...sample };
        })
      );

      const onlineList = samples.filter(s => s.online);
      onlineList.sort((a, b) => {
        if (a.readyAccounts !== b.readyAccounts) return b.readyAccounts - a.readyAccounts;
        if (a.idleAccounts !== b.idleAccounts) return b.idleAccounts - a.idleAccounts;
        if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
        return a.order - b.order;
      });
      const best = onlineList[0];
      const checkedAtMs = this.now();
      const status: WorkersLauncherStatus = best
        ? {
            state: "ok",
            readyAccounts: best.readyAccounts,
            idleAccounts: best.idleAccounts,
            onlineTargets: onlineList.length,
            candidateCount: candidates.length,
            checkedAtMs
          }
        : {
            state: "offline",
            readyAccounts: 0,
            idleAccounts: 0,
            onlineTargets: 0,
            candidateCount: candidates.length,
            checkedAtMs
          };
      this.cached = {
        key,
        expiresAtMs: checkedAtMs + (best ? this.positiveCacheMs : this.negativeCacheMs),
        status
      };
      this.inFlight = null;
      return status;
    })();

    this.inFlight = { key, promise };
    return promise;
  }
}

const LAUNCHER_CLIENT_SCRIPT = `(function(){
  'use strict';
  function byId(id){ return document.getElementById(id); }
  function setBadge(el, text, cls){
    if(!el) return;
    el.textContent = text;
    el.className = 'mini-badge ' + (cls || '');
  }
  function hydrateWorkers(){
    var badge = byId('launcherWorkersBadge');
    var meta = byId('launcherWorkersMeta');
    fetch('/dashboard/api/launcher/workers', { credentials: 'same-origin' })
      .then(function(r){ return r.json().then(function(d){ return { ok: r.ok, data: d }; }); })
      .then(function(res){
        var d = res.data || {};
        if(d.state === 'ok'){
          setBadge(badge, 'online', 'mini-badge-ok');
          if(meta) meta.textContent = d.readyAccounts + ' ready / ' + d.idleAccounts + ' idle accounts (' + d.onlineTargets + ' target online)';
        } else if(d.state === 'unconfigured'){
          setBadge(badge, 'unconfigured', '');
          if(meta) meta.textContent = 'No Gemini Workers targets configured.';
        } else {
          setBadge(badge, 'offline', 'mini-badge-warn');
          if(meta) meta.textContent = 'No online Workers target responded within the launcher deadline.';
        }
      })
      .catch(function(){
        setBadge(badge, 'offline', 'mini-badge-warn');
        if(meta) meta.textContent = 'Unable to probe Workers status right now.';
      });
  }
  function hydrateMini(){
    var badge = byId('launcherMiniBadge');
    var meta = byId('launcherMiniMeta');
    var note = byId('launcherMiniNote');
    fetch('/dashboard/api/launcher/mini', { credentials: 'same-origin' })
      .then(function(r){ return r.json().then(function(d){ return { ok: r.ok, data: d }; }); })
      .then(function(res){
        var d = res.data || {};
        if(d.state === 'ok'){
          setBadge(badge, 'online', 'mini-badge-ok');
          if(meta) meta.textContent = d.userCount + ' users · ' + d.clusterCount + ' clusters · ' + d.onlineDeviceCount + '/' + d.deviceCount + ' devices online';
        } else if(d.state === 'stale'){
          setBadge(badge, 'stale', 'mini-badge-warn');
          if(meta) meta.textContent = d.userCount + ' users · ' + d.clusterCount + ' clusters (cached snapshot; live RPC unavailable)';
          if(note){ note.textContent = 'Direct inspection remains available on ' + (d.adminMiniPublicUrl || 'Mini Admin') + '.'; note.classList.remove('is-hidden'); }
        } else if(d.state === 'unconfigured'){
          setBadge(badge, 'not configured', '');
          if(meta) meta.textContent = 'Mini federation credentials are not configured on this Main hub.';
          if(note){ note.textContent = 'You can still open ' + (d.adminMiniPublicUrl || 'Mini Admin') + ' directly.'; note.classList.remove('is-hidden'); }
        } else {
          setBadge(badge, 'offline', 'mini-badge-warn');
          if(meta) meta.textContent = 'Nomsod Mini control plane is currently unreachable. Main and Workers are unaffected.';
          if(note){ note.textContent = 'Check status or use direct origin: ' + (d.adminMiniPublicUrl || 'Mini Admin') + '.'; note.classList.remove('is-hidden'); }
        }
      })
      .catch(function(){
        setBadge(badge, 'offline', 'mini-badge-warn');
        if(meta) meta.textContent = 'Unable to probe Nomsod Mini status right now.';
      });
  }
  hydrateWorkers();
  hydrateMini();
})();`;

export interface MainHomeLauncherOptions {
  version: string;
  email: string;
  nodeName: string;
  clusterId: string;
  coreTotalDevices: number;
  coreOnlineDevices: number;
  tunnelReady: boolean;
  runtimeAlive: boolean;
  miniConfigured: boolean;
  adminMiniPublicUrl: string;
  styleNonce: string;
  scriptNonce: string;
}

/**
 * Renders the non-blocking authenticated Main Home Launcher (`GET /`).
 * Populates the `Main` card inline from local state while `Workers` and `Nomsod Mini`
 * cards hydrate independently via asynchronous same-origin launcher API endpoints.
 */
export function renderMainHomeLauncherHtml(opts: MainHomeLauncherOptions): string {
  const mainHealthy = opts.tunnelReady && opts.runtimeAlive;
  const mainBadgeClass = mainHealthy ? "mini-badge mini-badge-ok" : "mini-badge mini-badge-warn";
  const mainBadgeText = mainHealthy ? "online" : "degraded";
  const miniInitBadge = opts.miniConfigured ? "checking" : "not configured";
  const miniInitMeta = opts.miniConfigured
    ? "Checking Nomsod Mini control plane..."
    : "Mini federation credentials are not configured on this Main hub.";

  const bodyHtml = `<div class="mini-launcher-grid" id="mainHomeLauncher">
    <section class="mini-card" id="launcherMainCard">
      <div class="mini-card-head">
        <div>
          <h2 class="mini-card-title">Main</h2>
          <div class="mini-card-sub">Personal cluster control console (7 tabs)</div>
        </div>
        <span class="${mainBadgeClass}">${escapeHtml(mainBadgeText)}</span>
      </div>
      <div class="cockpit-grid">
        <div class="cockpit-stat"><div class="k">Hub Node</div><div class="v">${escapeHtml(opts.nodeName)}</div></div>
        <div class="cockpit-stat"><div class="k">Cluster</div><div class="v">${escapeHtml(opts.clusterId)}</div></div>
        <div class="cockpit-stat"><div class="k">Core Devices</div><div class="v">${opts.coreOnlineDevices}/${opts.coreTotalDevices} online</div></div>
        <div class="cockpit-stat"><div class="k">Tunnel</div><div class="v">${opts.tunnelReady ? "ready" : "not ready"}</div></div>
      </div>
      <div class="mini-user-actions">
        <a class="btn-link" href="/main">Open Main Console</a>
      </div>
    </section>

    <section class="mini-card" id="launcherWorkersCard">
      <div class="mini-card-head">
        <div>
          <h2 class="mini-card-title">Workers</h2>
          <div class="mini-card-sub">Gemini Workers fleet dashboard</div>
        </div>
        <span id="launcherWorkersBadge" class="mini-badge">checking</span>
      </div>
      <div id="launcherWorkersMeta" class="mini-card-sub">Checking Workers targets...</div>
      <div class="mini-user-actions">
        <a class="btn-link" href="/workers">Open Workers</a>
      </div>
    </section>

    <section class="mini-card" id="launcherMiniCard">
      <div class="mini-card-head">
        <div>
          <h2 class="mini-card-title">Nomsod Mini</h2>
          <div class="mini-card-sub">Isolated multi-tenant lifecycle control plane</div>
        </div>
        <span id="launcherMiniBadge" class="mini-badge">${escapeHtml(miniInitBadge)}</span>
      </div>
      <div id="launcherMiniMeta" class="mini-card-sub">${escapeHtml(miniInitMeta)}</div>
      <div id="launcherMiniNote" class="mini-notice is-hidden" role="status"></div>
      <div class="mini-user-actions">
        <a class="btn-link" href="/mini">Manage Mini Lifecycle</a>
        <a class="btn-link" href="${escapeHtml(opts.adminMiniPublicUrl)}" target="_blank" rel="noopener noreferrer">Open Mini Admin</a>
      </div>
    </section>
  </div>`;

  return renderMiniShellPage({
    title: "Nomsod MCP — Home",
    brandLabel: "Nomsod MCP",
    version: opts.version,
    email: opts.email,
    homeHref: "/",
    logoutUrl: "/dashboard/logout",
    styleNonce: opts.styleNonce,
    scriptNonce: opts.scriptNonce,
    extraHeaderHtml: `<a class="btn-link" href="/main">Main</a><a class="btn-link" href="/mini">Mini</a>`,
    bodyHtml,
    scripts: [LAUNCHER_CLIENT_SCRIPT]
  });
}

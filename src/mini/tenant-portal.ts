import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import {
  escapeHtml,
  renderDashboardPage,
  renderLoginPage,
  renderMiniShellPage
} from "../dashboard-ui/html.js";
import { MiniBootConfigSchema } from "../shared/mini-contracts.js";
import {
  MINI_CLUSTER_ID_HEX_RE,
  type MiniActorId,
  type MiniClusterRecord
} from "../shared/mini-types.js";
import { handleMiniClusterApi } from "./cluster-api.js";
import { validateSafeNextPath } from "./mini-oauth.js";
import { isAdminDataAccessAllowed } from "./mini-policy.js";
import type { MiniDnsLookup } from "./mini-ssrf.js";
import type { MiniServerContext } from "./server.js";
import { sendMiniJson } from "./server-helpers.js";
import { MINI_PORTAL_CLUSTER_BAR_SCRIPT } from "./tenant-portal-client.js";
import {
  mintCspNonces,
  renderClusterSwitcherStrip,
  sanitizeClusterForApi,
  sendStrictMiniHtml,
  statusBadgeClass
} from "./ui-shared.js";

const PORTAL_CLUSTER_PAGE_RE = /^\/portal\/c\/([^/]+)\/?$/;
const PORTAL_API_CLUSTER_SUB_RE = /^\/portal\/api\/clusters\/([^/]+)(\/.*)$/;

export interface MiniPortalHandlerOptions {
  now?: () => number;
  relayLookupHost?: MiniDnsLookup;
  extraBlockedIps?: Iterable<string>;
}

function collectOnlineWireIds(ctx: MiniServerContext, clusters: readonly MiniClusterRecord[]): Set<string> {
  const set = new Set<string>();
  for (const c of clusters) {
    for (const dev of ctx.hub.listClusterDevices(c.clusterId)) {
      set.add(dev.wireDeviceId);
    }
  }
  return set;
}

function renderPortalBarHtml(
  cluster: MiniClusterRecord,
  effectiveStatus: string,
  isDefault: boolean,
  nowMs: number
): string {
  const isRevoked = cluster.status === "revoked";
  const adminAllowed = isAdminDataAccessAllowed(cluster, nowMs);
  const accessLabel =
    cluster.accessMode === "on-demand" && cluster.onDemandGrantExpiresAtMs
      ? `on-demand until ${new Date(cluster.onDemandGrantExpiresAtMs).toISOString().slice(0, 16)}Z`
      : cluster.accessMode;
  const hourOptions = [1, 2, 4, 8, 12, 24]
    .map(h => `<option value="${h}"${h === 4 ? " selected" : ""}>${h}h</option>`)
    .join("");

  return `<section class="mini-bar" id="miniPortalBar" aria-label="Workspace owner settings">
    <div class="mini-bar-meta">
      <span class="${statusBadgeClass(effectiveStatus)}">${escapeHtml(effectiveStatus)}</span>
      <span class="${statusBadgeClass(adminAllowed ? cluster.accessMode : "disabled")}">admin access: ${escapeHtml(accessLabel)}</span>
      ${isDefault ? `<span class="mini-badge mini-badge-ok">default</span>` : ""}
      <span class="mini-mono">${escapeHtml(cluster.clusterId)}</span>
    </div>
    <div class="mini-bar-actions">
      ${
        !isDefault && !isRevoked
          ? `<button id="miniPortalSetDefaultBtn" type="button" class="status-btn">Set as Default</button>`
          : ""
      }
      ${
        !isRevoked
          ? `<select id="miniPortalAccessSelect" class="mini-select" aria-label="Remote admin access mode">
               <option value="managed"${cluster.accessMode === "managed" ? " selected" : ""}>Admin: managed</option>
               <option value="on-demand"${cluster.accessMode === "on-demand" ? " selected" : ""}>Admin: on-demand</option>
               <option value="disabled"${cluster.accessMode === "disabled" ? " selected" : ""}>Admin: disabled</option>
             </select>
             <select id="miniPortalHoursSelect" class="mini-select${cluster.accessMode === "on-demand" ? "" : " is-hidden"}" aria-label="On-demand grant duration">
               ${hourOptions}
             </select>
             <button id="miniPortalAccessApplyBtn" type="button" class="status-btn">Save Access</button>
             <button id="miniPortalExportBtn" type="button" class="status-btn">Export .tar.gz</button>`
          : ""
      }
      <button id="miniPortalAuditBtn" type="button" class="status-btn">Admin Access Audit</button>
    </div>
  </section>`;
}

/**
 * Owner-only tenant portal HTTP handler served strictly under `https://mini.nomsod.net/portal*`.
 */
export function createMiniPortalHandler(
  options?: MiniPortalHandlerOptions
): (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: MiniServerContext
) => Promise<void> {
  const now = options?.now ?? (() => Date.now());

  return async (req, res, url, ctx) => {
    const method = (req.method ?? "GET").toUpperCase();
    const pathname = url.pathname;
    const nowMs = now();
    const isApi = pathname.startsWith("/portal/api/");

    const auth = ctx.oauth.authenticatePortalSession(req);
    if (!auth.ok) {
      if (isApi) {
        sendMiniJson(res, 401, { error: auth.code });
        return;
      }
      if (method === "GET") {
        const rawNext = url.searchParams.get("next");
        const candidate = rawNext !== null ? rawNext : pathname;
        const safeNext = validateSafeNextPath(candidate, "mini-portal");
        const nonces = mintCspNonces();
        const html = renderLoginPage(ctx.serverVersion, true, {
          title: "Nomsod Mini — Sign In",
          brandLabel: "Nomsod Mini",
          subtitle: "Personal Console",
          loginUrl: "/portal/login",
          nextPath: safeNext === "/portal" ? undefined : safeNext,
          note: "Sign in with your invited Google account to manage your workspaces or connect a computer.",
          styleNonce: nonces.styleNonce
        });
        sendStrictMiniHtml(res, 200, html, { styleNonce: nonces.styleNonce });
        return;
      }
      sendMiniJson(res, 404, { error: "not_found" });
      return;
    }

    const user = auth.user;
    const actorId = user.userId as MiniActorId;

    if (!isApi) {
      if (method !== "GET") {
        sendMiniJson(res, 405, { error: "method_not_allowed" });
        return;
      }
      if (pathname === "/portal" || pathname === "/portal/") {
        const owned = ctx.registry.listClustersForUser(user.userId);
        const defaultCluster =
          user.defaultClusterId !== null
            ? owned.find(c => c.clusterId === user.defaultClusterId && c.status !== "revoked")
            : undefined;
        if (defaultCluster) {
          res.writeHead(302, {
            location: `/portal/c/${encodeURIComponent(defaultCluster.clusterId)}`,
            "cache-control": "private, no-store"
          });
          res.end();
          return;
        }
        const available = owned.filter(c => c.status !== "revoked");
        const linksHtml =
          available.length > 0
            ? `<div class="mini-cluster-tabs">${available
                .map(
                  c =>
                    `<a class="mini-cluster-pill" href="/portal/c/${encodeURIComponent(c.clusterId)}">${escapeHtml(c.slug)}</a>`
                )
                .join("")}</div>`
            : `<p>Contact your administrator if you need a new workspace provisioned.</p>`;
        const nonces = mintCspNonces();
        const html = renderMiniShellPage({
          title: "Nomsod Mini",
          brandLabel: "Nomsod Mini",
          version: ctx.serverVersion,
          email: user.email,
          homeHref: "/portal",
          logoutUrl: "/portal/logout",
          extraHeaderHtml: `<a class="btn-link" href="/download">Download App</a>`,
          styleNonce: nonces.styleNonce,
          bodyHtml: `<div class="mini-empty-panel">
            <h2>No default workspace selected</h2>
            <p>${
              available.length > 0
                ? "Select one of your active workspaces below to open it and optionally set it as your default."
                : "You do not currently have an active workspace assigned to this account."
            }</p>
            ${linksHtml}
          </div>`
        });
        sendStrictMiniHtml(res, 200, html, { styleNonce: nonces.styleNonce });
        return;
      }

      const pageMatch = PORTAL_CLUSTER_PAGE_RE.exec(pathname);
      if (pageMatch?.[1]) {
        const clusterId = pageMatch[1];
        if (!MINI_CLUSTER_ID_HEX_RE.test(clusterId)) {
          sendMiniJson(res, 404, { error: "cluster_not_found" });
          return;
        }
        const snapshot = ctx.registry.getSnapshot();
        const cluster = snapshot.clusters.find(
          c => c.clusterId === clusterId && c.ownerUserId === user.userId
        );
        if (!cluster) {
          sendMiniJson(res, 404, { error: "cluster_not_found" });
          return;
        }
        const owned = snapshot.clusters.filter(c => c.ownerUserId === user.userId);
        const onlineWireIds = collectOnlineWireIds(ctx, owned);
        const sanitizedCluster = sanitizeClusterForApi(
          cluster,
          user,
          snapshot.devices.filter(d => d.clusterId === clusterId),
          onlineWireIds,
          nowMs
        );
        const apiBase = `/portal/api/clusters/${clusterId}`;
        const isDefault = user.defaultClusterId === clusterId;
        const boot = MiniBootConfigSchema.parse({
          surface: "mini-portal",
          apiBase,
          loginUrl: "/portal/login",
          logoutUrl: "/portal/logout",
          installMode: "mini",
          agentDownloadReady: ctx.agentDownloadReady,
          miniPublicBaseUrl: ctx.miniPublicUrl,
          mcpUrl: `${ctx.miniPublicUrl}/c/${clusterId}/mcp`,
          userId: user.userId,
          clusterId,
          capabilities: {
            showMain: false,
            showWorkers: false,
            showClusterSync: false,
            showSshMesh: false,
            showSshTargets: false,
            showSupportGuests: false,
            showIncidentsArchive: false,
            canEnrollDevice: true,
            canRevokeDevice: true,
            canExportCluster: true,
            canUpgradeAccessMode: true,
            canDowngradeAccessMode: true
          }
        });
        const switcherHtml = renderClusterSwitcherStrip({
          breadcrumbHtml: `<span class="mini-crumb">Workspaces</span><span class="mini-crumb-sep">/</span>`,
          clusters: owned,
          activeClusterId: clusterId,
          defaultClusterId: user.defaultClusterId,
          buildHref: id => `/portal/c/${encodeURIComponent(id)}`
        });
        const portalBarHtml = renderPortalBarHtml(
          cluster,
          sanitizedCluster.effectiveStatus,
          isDefault,
          nowMs
        );
        const nonces = mintCspNonces();
        const html = renderDashboardPage(ctx.serverVersion, user.email, nonces.scriptNonce, {
          title: `${cluster.slug} — Nomsod Mini`,
          brandLabel: "Nomsod Mini",
          homeHref: "/portal",
          extraHeaderHtml: `<a class="btn-link" href="/download">Download App</a>`,
          styleNonce: nonces.styleNonce,
          boot,
          topStripHtml: `${switcherHtml}${portalBarHtml}`,
          extraDataJson: { id: "nomsodMiniData", value: { cluster: sanitizedCluster, isDefault } },
          extraScripts: [MINI_PORTAL_CLUSTER_BAR_SCRIPT]
        });
        sendStrictMiniHtml(res, 200, html, nonces);
        return;
      }

      sendMiniJson(res, 404, { error: "not_found" });
      return;
    }

    // Authenticated /portal/api/* routes
    if (method === "GET" && pathname === "/portal/api/clusters") {
      const snapshot = ctx.registry.getSnapshot();
      const owned = snapshot.clusters.filter(c => c.ownerUserId === user.userId);
      const onlineWireIds = collectOnlineWireIds(ctx, owned);
      sendMiniJson(res, 200, {
        ok: true,
        defaultClusterId: user.defaultClusterId,
        clusters: owned.map(c =>
          sanitizeClusterForApi(
            c,
            user,
            snapshot.devices.filter(d => d.clusterId === c.clusterId),
            onlineWireIds,
            nowMs
          )
        )
      });
      return;
    }

    const apiClusterMatch = PORTAL_API_CLUSTER_SUB_RE.exec(pathname);
    if (apiClusterMatch?.[1] && apiClusterMatch[2]) {
      const clusterId = apiClusterMatch[1];
      const subPath = apiClusterMatch[2];
      if (!MINI_CLUSTER_ID_HEX_RE.test(clusterId)) {
        sendMiniJson(res, 404, { error: "cluster_not_found" });
        return;
      }
      const cluster = ctx.registry.findClusterById(clusterId);
      if (!cluster || cluster.ownerUserId !== user.userId) {
        sendMiniJson(res, 404, { error: "cluster_not_found" });
        return;
      }

      if (method === "GET" && subPath === "/owner-audit") {
        const rawLimit = Number(url.searchParams.get("limit") ?? "50");
        const events = await ctx.audit.readTenantOwnerVisibleEvents(
          clusterId,
          Number.isFinite(rawLimit) ? rawLimit : 50
        );
        sendMiniJson(res, 200, { ok: true, clusterId, events });
        return;
      }

      await handleMiniClusterApi({
        req,
        res,
        url,
        subPath,
        apiBase: `/portal/api/clusters/${clusterId}`,
        clusterId,
        ownerUserId: user.userId,
        callerKind: "owner",
        actorId,
        actorEmail: user.email,
        surface: "mini-portal",
        configuredPublicBaseUrl: ctx.miniPublicUrl,
        ctx,
        nowMs,
        relayLookupHost: options?.relayLookupHost,
        extraBlockedIps: options?.extraBlockedIps
      });
      return;
    }

    sendMiniJson(res, 404, { error: "not_found" });
  };
}

import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import {
  escapeHtml,
  readJsonBody,
  renderDashboardPage,
  renderLoginPage,
  renderMiniShellPage
} from "../dashboard-ui/html.js";
import { MiniBootConfigSchema } from "../shared/mini-contracts.js";
import {
  MINI_CLUSTER_ID_HEX_RE,
  MINI_USER_ID_RE,
  type MiniActorId,
  type MiniClusterRecord,
  type MiniUserRecord
} from "../shared/mini-types.js";
import {
  MINI_ADMIN_CLUSTER_BAR_SCRIPT,
  MINI_ADMIN_LAUNCHER_SCRIPT
} from "./admin-ui-client.js";
import { handleMiniClusterApi } from "./cluster-api.js";
import { validateSafeNextPath } from "./mini-oauth.js";
import { isAdminDataAccessAllowed } from "./mini-policy.js";
import type { MiniDnsLookup } from "./mini-ssrf.js";
import type { MiniServerContext } from "./server.js";
import { sendMiniJson } from "./server-helpers.js";
import { MiniRegistryError } from "./tenant-registry.js";
import {
  mintCspNonces,
  renderClusterSwitcherStrip,
  requireMiniJsonMutation,
  sanitizeClusterForApi,
  sanitizeUserForApi,
  sendStrictMiniHtml,
  statusBadgeClass
} from "./ui-shared.js";

const USER_PAGE_RE = /^\/u\/([^/]+)\/?$/;
const CLUSTER_PAGE_RE = /^\/u\/([^/]+)\/c\/([^/]+)\/?$/;
const API_USER_RE = /^\/admin\/api\/users\/([^/]+)$/;
const API_USER_ACTION_RE = /^\/admin\/api\/users\/([^/]+)\/(status|reset-sub|delete-invite|clusters)$/;
const API_CLUSTER_SUB_RE = /^\/admin\/api\/users\/([^/]+)\/clusters\/([^/]+)(\/.*)$/;

export interface MiniAdminHandlerOptions {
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

function renderAdminBarHtml(user: MiniUserRecord, cluster: MiniClusterRecord, effectiveStatus: string, nowMs: number): string {
  const isRevoked = cluster.status === "revoked";
  const dataAllowed = isAdminDataAccessAllowed(cluster, nowMs);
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
      <span class="mini-mono">${escapeHtml(user.email)}</span>
      <span class="${statusBadgeClass(effectiveStatus)}">${escapeHtml(effectiveStatus)}</span>
      <span class="${statusBadgeClass(dataAllowed ? cluster.accessMode : "disabled")}">access: ${escapeHtml(accessLabel)}</span>
      <span class="mini-mono">${escapeHtml(cluster.clusterId)}</span>
    </div>
    <div class="mini-bar-actions">
      <button id="miniAdminNewClusterBtn" type="button" class="status-btn">+ Cluster</button>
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

function sendRegistryOrJsonError(res: ServerResponse, err: unknown): void {
  if (err instanceof MiniRegistryError) {
    sendMiniJson(res, err.httpStatus, { error: err.code, message: err.message });
    return;
  }
  if (err instanceof Error && err.message === "payload_too_large") {
    sendMiniJson(res, 413, { error: "payload_too_large" });
    return;
  }
  if (err instanceof Error && (err.message === "invalid_json_object" || err instanceof SyntaxError)) {
    sendMiniJson(res, 400, { error: "invalid_json" });
    return;
  }
  sendMiniJson(res, 500, { error: "internal_error" });
}

/**
 * Standalone `mini-admin` HTTP handler served strictly on `admin-mini.nomsod.net`
 * (behind Cloudflare Access JWKS verification in `MiniServer` plus pinned admin Google OAuth).
 */
export function createMiniAdminHandler(
  options?: MiniAdminHandlerOptions
): (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  cfEmail: string,
  ctx: MiniServerContext
) => Promise<void> {
  const now = options?.now ?? (() => Date.now());

  return async (req, res, url, cfEmail, ctx) => {
    const method = (req.method ?? "GET").toUpperCase();
    const pathname = url.pathname;
    const nowMs = now();
    const isApi = pathname.startsWith("/admin/api/");

    const auth = ctx.oauth.authenticateAdminSession(req, cfEmail);
    if (!auth.ok) {
      if (isApi) {
        sendMiniJson(res, 401, { error: auth.code });
        return;
      }
      if (method === "GET") {
        const rawNext = url.searchParams.get("next");
        const candidate = rawNext !== null ? rawNext : pathname;
        const safeNext = validateSafeNextPath(candidate, "mini-admin");
        const nonces = mintCspNonces();
        const html = renderLoginPage(ctx.serverVersion, true, {
          title: "Nomsod Mini Admin — Sign In",
          brandLabel: "Nomsod Mini Admin",
          subtitle: "Operator Console",
          loginUrl: "/admin/login",
          nextPath: safeNext === "/" ? undefined : safeNext,
          note: "Cloudflare Access and pinned administrator Google account required.",
          styleNonce: nonces.styleNonce
        });
        sendStrictMiniHtml(res, 200, html, { styleNonce: nonces.styleNonce });
        return;
      }
      sendMiniJson(res, 404, { error: "not_found" });
      return;
    }

    const adminEmail = auth.session.email;
    const actorId = `admin:${adminEmail}` as MiniActorId;

    if (!isApi) {
      if (method !== "GET") {
        sendMiniJson(res, 405, { error: "method_not_allowed" });
        return;
      }
      if (pathname === "/") {
        const snapshot = ctx.registry.getSnapshot();
        const onlineWireIds = collectOnlineWireIds(ctx, snapshot.clusters);
        const users = snapshot.users
          .slice()
          .sort((a, b) => b.createdAtMs - a.createdAtMs)
          .map(u =>
            sanitizeUserForApi(
              u,
              snapshot.clusters.filter(c => c.ownerUserId === u.userId),
              snapshot.devices,
              onlineWireIds,
              nowMs
            )
          );
        const nonces = mintCspNonces();
        const bodyHtml = `<div class="mini-launcher-grid">
          <section class="mini-card">
            <div class="mini-card-head">
              <div>
                <h2 class="mini-card-title">Invite Tenant User</h2>
                <div class="mini-card-sub">Creates a single-owner account and initial cluster bound on first verified Google sign-in.</div>
              </div>
            </div>
            <form id="miniInviteForm" class="mini-form-grid">
              <div class="mini-field">
                <label for="inviteEmail">Google Email</label>
                <input id="inviteEmail" class="mini-input" type="email" required placeholder="user@example.com" />
              </div>
              <div class="mini-field">
                <label for="inviteName">Display Name</label>
                <input id="inviteName" class="mini-input" type="text" required placeholder="Alice" />
              </div>
              <div class="mini-field">
                <label for="inviteSlug">Initial Cluster Slug</label>
                <input id="inviteSlug" class="mini-input" type="text" required placeholder="home" />
              </div>
              <div class="mini-field">
                <button type="submit" class="btn-primary">Send Invite</button>
              </div>
            </form>
            <div id="inviteHint" class="mini-notice is-hidden" role="status"></div>
          </section>
          <section class="mini-card">
            <div class="mini-card-head">
              <h2 class="mini-card-title">Tenant Users (${users.length})</h2>
              <input id="miniUserFilter" class="mini-input" type="search" placeholder="Filter email, user, cluster..." />
            </div>
            <div id="miniUsersList" class="mini-launcher-grid"></div>
          </section>
        </div>`;
        const html = renderMiniShellPage({
          title: "Nomsod Mini Admin",
          brandLabel: "Nomsod Mini Admin",
          version: ctx.serverVersion,
          email: adminEmail,
          homeHref: "/",
          logoutUrl: "/admin/logout",
          styleNonce: nonces.styleNonce,
          scriptNonce: nonces.scriptNonce,
          bodyHtml,
          extraDataJson: { id: "nomsodMiniData", value: { users, adminEmail } },
          scripts: [MINI_ADMIN_LAUNCHER_SCRIPT]
        });
        sendStrictMiniHtml(res, 200, html, nonces);
        return;
      }

      const userPageMatch = USER_PAGE_RE.exec(pathname);
      if (userPageMatch?.[1]) {
        const userId = userPageMatch[1];
        if (!MINI_USER_ID_RE.test(userId)) {
          sendMiniJson(res, 404, { error: "user_not_found" });
          return;
        }
        const user = ctx.registry.findUserById(userId);
        if (!user) {
          sendMiniJson(res, 404, { error: "user_not_found" });
          return;
        }
        const clusters = ctx.registry.listClustersForUser(userId);
        const preferred =
          (user.defaultClusterId && clusters.find(c => c.clusterId === user.defaultClusterId && c.status !== "revoked")) ||
          clusters.find(c => c.status !== "revoked") ||
          clusters[0];
        if (preferred) {
          res.writeHead(302, {
            location: `/u/${encodeURIComponent(user.userId)}/c/${encodeURIComponent(preferred.clusterId)}`,
            "cache-control": "private, no-store"
          });
          res.end();
          return;
        }
        const nonces = mintCspNonces();
        const html = renderMiniShellPage({
          title: `${user.displayName} — Nomsod Mini Admin`,
          brandLabel: "Nomsod Mini Admin",
          version: ctx.serverVersion,
          email: adminEmail,
          homeHref: "/",
          logoutUrl: "/admin/logout",
          styleNonce: nonces.styleNonce,
          bodyHtml: `<div class="mini-empty-panel">
            <h2>No clusters for ${escapeHtml(user.displayName)}</h2>
            <p>${escapeHtml(user.email)} has no clusters yet.</p>
            <p><a class="btn-link" href="/">Back to Launcher</a></p>
          </div>`
        });
        sendStrictMiniHtml(res, 200, html, { styleNonce: nonces.styleNonce });
        return;
      }

      const clusterPageMatch = CLUSTER_PAGE_RE.exec(pathname);
      if (clusterPageMatch?.[1] && clusterPageMatch[2]) {
        const userId = clusterPageMatch[1];
        const clusterId = clusterPageMatch[2];
        if (!MINI_USER_ID_RE.test(userId) || !MINI_CLUSTER_ID_HEX_RE.test(clusterId)) {
          sendMiniJson(res, 404, { error: "cluster_not_found" });
          return;
        }
        const snapshot = ctx.registry.getSnapshot();
        const user = snapshot.users.find(u => u.userId === userId);
        const cluster = snapshot.clusters.find(c => c.clusterId === clusterId && c.ownerUserId === userId);
        if (!user || !cluster) {
          sendMiniJson(res, 404, { error: "cluster_not_found" });
          return;
        }
        const userClusters = snapshot.clusters.filter(c => c.ownerUserId === userId);
        const onlineWireIds = collectOnlineWireIds(ctx, userClusters);
        const sanitizedCluster = sanitizeClusterForApi(
          cluster,
          user,
          snapshot.devices.filter(d => d.clusterId === clusterId),
          onlineWireIds,
          nowMs
        );
        const sanitizedUser = sanitizeUserForApi(user, userClusters, snapshot.devices, onlineWireIds, nowMs);
        const apiBase = `/admin/api/users/${userId}/clusters/${clusterId}`;
        const boot = MiniBootConfigSchema.parse({
          surface: "mini-admin",
          apiBase,
          loginUrl: "/admin/login",
          logoutUrl: "/admin/logout",
          installMode: "mini",
          agentDownloadReady: ctx.agentDownloadReady,
          miniPublicBaseUrl: ctx.miniPublicUrl,
          adminMiniPublicBaseUrl: ctx.adminMiniPublicUrl,
          mcpUrl: `${ctx.miniPublicUrl}/c/${clusterId}/mcp`,
          userId,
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
            canUpgradeAccessMode: false,
            canDowngradeAccessMode: true
          }
        });
        const breadcrumbHtml = `<a class="mini-crumb" href="/">All Users</a>
          <span class="mini-crumb-sep">/</span>
          <span class="mini-crumb">${escapeHtml(user.displayName)}</span>
          <span class="mini-crumb-sep">/</span>`;
        const switcherHtml = renderClusterSwitcherStrip({
          breadcrumbHtml,
          clusters: userClusters,
          activeClusterId: clusterId,
          defaultClusterId: user.defaultClusterId,
          buildHref: id => `/u/${encodeURIComponent(userId)}/c/${encodeURIComponent(id)}`
        });
        const adminBarHtml = renderAdminBarHtml(user, cluster, sanitizedCluster.effectiveStatus, nowMs);
        const nonces = mintCspNonces();
        const html = renderDashboardPage(ctx.serverVersion, adminEmail, nonces.scriptNonce, {
          title: `${cluster.slug} · ${user.displayName} — Mini Admin`,
          brandLabel: "Nomsod Mini Admin",
          homeHref: "/",
          styleNonce: nonces.styleNonce,
          boot,
          extraHeaderHtml: `<a class="btn-link" href="/">Users</a>`,
          topStripHtml: `${switcherHtml}${adminBarHtml}`,
          extraDataJson: { id: "nomsodMiniData", value: { user: sanitizedUser, cluster: sanitizedCluster } },
          extraScripts: [MINI_ADMIN_CLUSTER_BAR_SCRIPT]
        });
        sendStrictMiniHtml(res, 200, html, nonces);
        return;
      }

      sendMiniJson(res, 404, { error: "not_found" });
      return;
    }

    // Authenticated /admin/api/* routes
    try {
      if (method === "GET" && pathname === "/admin/api/users") {
        const snapshot = ctx.registry.getSnapshot();
        const onlineWireIds = collectOnlineWireIds(ctx, snapshot.clusters);
        const users = snapshot.users.map(u =>
          sanitizeUserForApi(
            u,
            snapshot.clusters.filter(c => c.ownerUserId === u.userId),
            snapshot.devices,
            onlineWireIds,
            nowMs
          )
        );
        sendMiniJson(res, 200, { ok: true, users });
        return;
      }

      if (method === "POST" && pathname === "/admin/api/users/invite") {
        if (!requireMiniJsonMutation(req, res, url, ctx.adminMiniPublicUrl)) return;
        const body = await readJsonBody(req, 16_384);
        const email = typeof body.email === "string" ? body.email : "";
        const displayName = typeof body.displayName === "string" ? body.displayName : "";
        const initialSlug = typeof body.initialSlug === "string" ? body.initialSlug : "";
        const initialClusterName =
          typeof body.initialClusterName === "string" && body.initialClusterName.trim()
            ? body.initialClusterName
            : undefined;
        const result = await ctx.registry.inviteUser({
          email,
          displayName,
          initialSlug,
          initialClusterName,
          actorId,
          nowMs
        });
        await ctx.audit.adminActions.append({
          event: "invite_user",
          outcome: "ok",
          tsMs: nowMs,
          authChannel: "mini-admin-cf",
          actorId,
          claimedActorEmail: adminEmail,
          targetUserId: result.user.userId,
          clusterId: result.cluster.clusterId,
          detail: { slug: result.cluster.slug }
        });
        sendMiniJson(res, 201, {
          ok: true,
          user: sanitizeUserForApi(result.user, [result.cluster], [], new Set(), nowMs),
          cluster: sanitizeClusterForApi(result.cluster, result.user, [], new Set(), nowMs),
          gmailDuplicateEmails: result.gmailDuplicateEmails
        });
        return;
      }

      const apiUserMatch = API_USER_RE.exec(pathname);
      if (method === "GET" && apiUserMatch?.[1]) {
        const userId = apiUserMatch[1];
        if (!MINI_USER_ID_RE.test(userId)) {
          sendMiniJson(res, 404, { error: "user_not_found" });
          return;
        }
        const snapshot = ctx.registry.getSnapshot();
        const user = snapshot.users.find(u => u.userId === userId);
        if (!user) {
          sendMiniJson(res, 404, { error: "user_not_found" });
          return;
        }
        const clusters = snapshot.clusters.filter(c => c.ownerUserId === userId);
        const onlineWireIds = collectOnlineWireIds(ctx, clusters);
        sendMiniJson(res, 200, {
          ok: true,
          user: sanitizeUserForApi(user, clusters, snapshot.devices, onlineWireIds, nowMs)
        });
        return;
      }

      const apiUserActionMatch = API_USER_ACTION_RE.exec(pathname);
      if (apiUserActionMatch?.[1] && apiUserActionMatch[2]) {
        const userId = apiUserActionMatch[1];
        const action = apiUserActionMatch[2];
        if (!MINI_USER_ID_RE.test(userId)) {
          sendMiniJson(res, 404, { error: "user_not_found" });
          return;
        }
        if (method === "GET" && action === "clusters") {
          const snapshot = ctx.registry.getSnapshot();
          const user = snapshot.users.find(u => u.userId === userId);
          if (!user) {
            sendMiniJson(res, 404, { error: "user_not_found" });
            return;
          }
          const clusters = snapshot.clusters.filter(c => c.ownerUserId === userId);
          const onlineWireIds = collectOnlineWireIds(ctx, clusters);
          sendMiniJson(res, 200, {
            ok: true,
            clusters: clusters.map(c =>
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
        if (method !== "POST") {
          sendMiniJson(res, 405, { error: "method_not_allowed" });
          return;
        }
        if (!requireMiniJsonMutation(req, res, url, ctx.adminMiniPublicUrl)) return;
        const body = await readJsonBody(req, 16_384);

        if (action === "status") {
          const status =
            body.status === "active" || body.status === "suspended" || body.status === "revoked"
              ? body.status
              : null;
          if (!status) {
            sendMiniJson(res, 400, { error: "invalid_status" });
            return;
          }
          const reason = typeof body.reason === "string" ? body.reason : undefined;
          const updated = await ctx.registry.setUserStatus({ userId, status, reason, actorId, nowMs });
          await ctx.audit.adminActions.append({
            event: "set_user_status",
            outcome: "ok",
            tsMs: nowMs,
            authChannel: "mini-admin-cf",
            actorId,
            claimedActorEmail: adminEmail,
            targetUserId: userId,
            reason,
            detail: { status }
          });
          sendMiniJson(res, 200, { ok: true, status: updated.status, userId: updated.userId });
          return;
        }

        if (action === "reset-sub") {
          const reason = typeof body.reason === "string" ? body.reason : "";
          const rebindTtlMs =
            typeof body.rebindTtlMs === "number" && Number.isFinite(body.rebindTtlMs)
              ? body.rebindTtlMs
              : typeof body.rebindTtlMinutes === "number" && Number.isFinite(body.rebindTtlMinutes)
                ? Math.round(body.rebindTtlMinutes * 60_000)
                : undefined;
          const revokeDevices = body.revokeDevices === true;
          const reset = await ctx.registry.resetUserSub({
            userId,
            reason,
            actorId,
            rebindTtlMs,
            revokeDevices,
            nowMs
          });
          await ctx.audit.adminActions.append({
            event: "reset_user_sub",
            outcome: "ok",
            tsMs: nowMs,
            authChannel: "mini-admin-cf",
            actorId,
            claimedActorEmail: adminEmail,
            targetUserId: userId,
            reason,
            detail: { rebindExpiresAtMs: reset.user.rebindExpiresAtMs ?? null, revokeDevices }
          });
          sendMiniJson(res, 200, {
            ok: true,
            userId: reset.user.userId,
            rebindExpiresAtMs: reset.user.rebindExpiresAtMs ?? null
          });
          return;
        }

        if (action === "delete-invite") {
          await ctx.registry.deleteUnverifiedInvite(userId);
          await ctx.audit.adminActions.append({
            event: "delete_unverified_invite",
            outcome: "ok",
            tsMs: nowMs,
            authChannel: "mini-admin-cf",
            actorId,
            claimedActorEmail: adminEmail,
            targetUserId: userId
          });
          sendMiniJson(res, 200, { ok: true, userId });
          return;
        }

        if (action === "clusters") {
          const slug = typeof body.slug === "string" ? body.slug : "";
          const displayName =
            typeof body.displayName === "string" && body.displayName.trim()
              ? body.displayName
              : slug;
          const created = await ctx.registry.createCluster({
            ownerUserId: userId,
            slug,
            displayName,
            actorId,
            nowMs
          });
          const owner = ctx.registry.findUserById(userId)!;
          await ctx.audit.adminActions.append({
            event: "create_cluster",
            outcome: "ok",
            tsMs: nowMs,
            authChannel: "mini-admin-cf",
            actorId,
            claimedActorEmail: adminEmail,
            targetUserId: userId,
            clusterId: created.clusterId,
            detail: { slug: created.slug }
          });
          sendMiniJson(res, 201, {
            ok: true,
            cluster: sanitizeClusterForApi(created, owner, [], new Set(), nowMs)
          });
          return;
        }
      }

      const apiClusterMatch = API_CLUSTER_SUB_RE.exec(pathname);
      if (apiClusterMatch?.[1] && apiClusterMatch[2] && apiClusterMatch[3]) {
        const userId = apiClusterMatch[1];
        const clusterId = apiClusterMatch[2];
        const subPath = apiClusterMatch[3];
        if (!MINI_USER_ID_RE.test(userId) || !MINI_CLUSTER_ID_HEX_RE.test(clusterId)) {
          sendMiniJson(res, 404, { error: "cluster_not_found" });
          return;
        }
        const user = ctx.registry.findUserById(userId);
        const cluster = ctx.registry.findClusterById(clusterId);
        if (!user || !cluster || cluster.ownerUserId !== userId) {
          sendMiniJson(res, 404, { error: "cluster_not_found" });
          return;
        }

        if (method === "POST" && subPath === "/status") {
          if (!requireMiniJsonMutation(req, res, url, ctx.adminMiniPublicUrl)) return;
          const body = await readJsonBody(req, 16_384);
          const status =
            body.status === "active" || body.status === "suspended" || body.status === "revoked"
              ? body.status
              : null;
          if (!status) {
            sendMiniJson(res, 400, { error: "invalid_status" });
            return;
          }
          const reason = typeof body.reason === "string" ? body.reason : undefined;
          const updated = await ctx.registry.setClusterStatus({
            userId,
            clusterId,
            status,
            reason,
            actorId,
            nowMs
          });
          await ctx.audit.adminActions.append({
            event: "set_cluster_status",
            outcome: "ok",
            tsMs: nowMs,
            authChannel: "mini-admin-cf",
            actorId,
            claimedActorEmail: adminEmail,
            targetOwnerId: userId,
            clusterId,
            reason,
            detail: { status }
          });
          await ctx.audit.appendTenantOwnerVisibleEvent(clusterId, {
            event: "set_cluster_status",
            outcome: "ok",
            tsMs: nowMs,
            authChannel: "mini-admin-cf",
            actorId,
            claimedActorEmail: adminEmail,
            reason,
            detail: { status }
          });
          sendMiniJson(res, 200, { ok: true, clusterId, status: updated.status });
          return;
        }

        if (method === "POST" && subPath === "/quotas") {
          if (!requireMiniJsonMutation(req, res, url, ctx.adminMiniPublicUrl)) return;
          const body = await readJsonBody(req, 16_384);
          const quotas: { maxDevices?: number; maxStorageBytes?: number; maxFiles?: number } = {};
          if (typeof body.maxDevices === "number") quotas.maxDevices = body.maxDevices;
          if (typeof body.maxStorageBytes === "number") quotas.maxStorageBytes = body.maxStorageBytes;
          if (typeof body.maxFiles === "number") quotas.maxFiles = body.maxFiles;
          if (Object.keys(quotas).length === 0) {
            sendMiniJson(res, 400, { error: "empty_quotas" });
            return;
          }
          const updated = await ctx.registry.setClusterQuotas({ userId, clusterId, quotas, nowMs });
          await ctx.audit.adminActions.append({
            event: "set_cluster_quotas",
            outcome: "ok",
            tsMs: nowMs,
            authChannel: "mini-admin-cf",
            actorId,
            claimedActorEmail: adminEmail,
            targetOwnerId: userId,
            clusterId,
            detail: { quotas: updated.quotas }
          });
          sendMiniJson(res, 200, { ok: true, clusterId, quotas: updated.quotas });
          return;
        }

        await handleMiniClusterApi({
          req,
          res,
          url,
          subPath,
          apiBase: `/admin/api/users/${userId}/clusters/${clusterId}`,
          clusterId,
          ownerUserId: userId,
          callerKind: "admin-remote",
          actorId,
          actorEmail: adminEmail,
          surface: "mini-admin",
          configuredPublicBaseUrl: ctx.adminMiniPublicUrl,
          ctx,
          nowMs,
          relayLookupHost: options?.relayLookupHost,
          extraBlockedIps: options?.extraBlockedIps
        });
        return;
      }

      sendMiniJson(res, 404, { error: "not_found" });
    } catch (err) {
      if (!res.headersSent) {
        sendRegistryOrJsonError(res, err);
      } else if (!res.destroyed) {
        res.destroy();
      }
    }
  };
}

import type { IncomingMessage, ServerResponse } from "node:http";
import type { URL } from "node:url";
import { validateSessionId } from "./session-store.js";
import { archiveIncidentsFile } from "../shared/incidents.js";
import type { SshTargetSaveParams } from "../shared/ssh-target-types.js";
import type { DashboardDeps } from "./dashboard-types.js";
import { isSameOriginAction, readJsonBody, sendJson } from "./dashboard-html.js";

function requireDashboardSession(
  req: IncomingMessage,
  res: ServerResponse,
  deps: DashboardDeps
): { email: string } | null {
  const session = deps.oauth.verifyDashboardSession(req);
  if (!session) {
    sendJson(res, 401, { error: "unauthorized" });
    return null;
  }
  return session;
}

function requireActionGuard(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: DashboardDeps
): { email: string } | null {
  const session = requireDashboardSession(req, res, deps);
  if (!session) return null;
  if (!isSameOriginAction(req, url, true, deps.publicBaseUrl)) {
    sendJson(res, 403, { error: "csrf_rejected" });
    return null;
  }
  return session;
}

async function readJsonBodyOrRespond(
  req: IncomingMessage,
  res: ServerResponse
): Promise<Record<string, unknown> | null> {
  try {
    return await readJsonBody(req);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "invalid_body";
    sendJson(res, msg === "payload_too_large" ? 413 : 400, { error: msg });
    return null;
  }
}

export async function handleDashboardActionRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  deps: DashboardDeps
): Promise<boolean> {
  if (method === "POST" && url.pathname === "/dashboard/api/session/status") {
    if (!requireActionGuard(req, res, url, deps)) return true;
    const body = await readJsonBodyOrRespond(req, res);
    if (!body) return true;
    const nextStatus = body.status;
    if (nextStatus !== "active" && nextStatus !== "done") {
      sendJson(res, 400, { error: "invalid_status" });
      return true;
    }
    let sessionId: string;
    try {
      sessionId = validateSessionId(typeof body.sessionId === "string" ? body.sessionId : "");
    } catch {
      sendJson(res, 400, { error: "invalid_session_id" });
      return true;
    }
    const current = await deps.sessionStore.getSession({ sessionId, checkpointLimit: 0 });
    if (!current.found || !current.session) {
      sendJson(res, 404, { error: "not_found" });
      return true;
    }
    if (current.session.status === nextStatus) {
      sendJson(res, 200, { ok: true, sessionId, status: nextStatus, changed: false, syncedPeers: 0 });
      return true;
    }
    if (nextStatus === "done") {
      const closed = await deps.sessionStore.closeSession({ sessionId });
      sendJson(res, 200, {
        ok: true,
        sessionId: closed.sessionId,
        status: "done",
        changed: true,
        syncedPeers: closed.syncedPeers
      });
      if (deps.relayStore) {
        void (async () => {
          try {
            const detail = await deps.sessionStore.getSession({ sessionId: closed.sessionId, mode: "compact" });
            if (detail.session) {
              const fallbackEnv = deps.clusterSecretsStore
                ? await deps.clusterSecretsStore.getDecryptedMap()
                : undefined;
              await deps.relayStore!.notifySessionEvent("session.close", detail.session, undefined, fallbackEnv);
            }
          } catch {}
        })();
      }
      return true;
    }
    const reopened = await deps.sessionStore.saveSessionCheckpoint({
      sessionId,
      reopen: true
    });
    sendJson(res, 200, {
      ok: true,
      sessionId: reopened.sessionId,
      status: "active",
      changed: true,
      syncedPeers: reopened.syncedPeers
    });
    return true;
  }

  if (method === "POST" && url.pathname === "/dashboard/api/ssh-mesh/revoke") {
    if (!requireActionGuard(req, res, url, deps)) return true;
    const body = await readJsonBodyOrRespond(req, res);
    if (!body) return true;
    const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
    if (!deviceId) {
      sendJson(res, 400, { error: "missing_device_id" });
      return true;
    }
    try {
      const result = await deps.sshMeshStore.revokeNode(deviceId);
      sendJson(res, 200, { ok: true, changed: result.changed, deviceId, revoked: true });
    } catch (err) {
      sendJson(res, 404, { error: err instanceof Error ? err.message : "not_found" });
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/dashboard/api/upstream-mcp/toggle") {
    if (!requireActionGuard(req, res, url, deps)) return true;
    if (!deps.upstreamMcpStore) {
      sendJson(res, 501, { error: "upstream_mcp_unavailable" });
      return true;
    }
    const body = await readJsonBodyOrRespond(req, res);
    if (!body) return true;
    const id = typeof body.id === "string" ? body.id.trim() : "";
    if (!id || typeof body.enabled !== "boolean") {
      sendJson(res, 400, { error: "invalid_params" });
      return true;
    }
    try {
      const result = await deps.upstreamMcpStore.setEnabled(id, body.enabled);
      sendJson(res, 200, { ok: true, id: result.record.id, enabled: result.record.enabled, syncedPeers: result.syncedPeers });
    } catch (err) {
      sendJson(res, 404, { error: err instanceof Error ? err.message : "not_found" });
    }
    return true;
  }

  if (method === "POST" && (url.pathname === "/dashboard/api/relay/toggle" || url.pathname === "/dashboard/api/relay/test")) {
    const session = requireActionGuard(req, res, url, deps);
    if (!session) return true;
    if (!deps.relayStore) {
      sendJson(res, 501, { error: "relay_unavailable" });
      return true;
    }
    const body = await readJsonBodyOrRespond(req, res);
    if (!body) return true;
    const id = typeof body.id === "string" ? body.id.trim() : "";
    if (!id) {
      sendJson(res, 400, { error: "invalid_params" });
      return true;
    }
    if (url.pathname === "/dashboard/api/relay/toggle") {
      if (typeof body.enabled !== "boolean") {
        sendJson(res, 400, { error: "invalid_params" });
        return true;
      }
      try {
        const result = await deps.relayStore.setEnabled(id, body.enabled);
        sendJson(res, 200, { ok: true, id: result.record.id, enabled: result.record.enabled, syncedPeers: result.syncedPeers });
      } catch (err) {
        sendJson(res, 404, { error: err instanceof Error ? err.message : "not_found" });
      }
      return true;
    }
    try {
      const fallbackEnv = deps.clusterSecretsStore
        ? await deps.clusterSecretsStore.getDecryptedMap()
        : undefined;
      const result = await deps.relayStore.testRelay(id, fallbackEnv, session.email);
      sendJson(res, result.ok ? 200 : 502, result);
    } catch (err) {
      sendJson(res, 404, { ok: false, error: err instanceof Error ? err.message : "not_found" });
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/dashboard/api/enroll") {
    if (!requireActionGuard(req, res, url, deps)) return true;
    if (!deps.createInstallCommand) {
      sendJson(res, 501, { error: "enrollment_unavailable" });
      return true;
    }
    const body = await readJsonBodyOrRespond(req, res);
    if (!body) return true;
    const platform = body.platform === "macos" ? "macos" : body.platform === "windows" ? "windows" : null;
    if (!platform) {
      sendJson(res, 400, { error: "invalid_platform" });
      return true;
    }
    const invite = deps.createInstallCommand(platform);
    sendJson(res, 200, {
      ok: true,
      platform,
      expiresIn: invite.expiresIn,
      command: platform === "macos" ? invite.macosCommand : invite.windowsCommand
    });
    return true;
  }

  if (method === "POST" && url.pathname === "/dashboard/api/support/create") {
    if (!requireActionGuard(req, res, url, deps)) return true;
    if (!deps.createSupportSession) {
      sendJson(res, 501, { error: "support_unavailable" });
      return true;
    }
    const body = await readJsonBodyOrRespond(req, res);
    if (!body) return true;
    const label = typeof body.label === "string" && body.label.trim() ? body.label.trim().slice(0, 120) : undefined;
    const persistent = typeof body.persistent === "boolean" ? body.persistent : true;
    const ttlMinutes =
      body.ttlMinutes === null
        ? null
        : typeof body.ttlMinutes === "number" && Number.isFinite(body.ttlMinutes)
          ? body.ttlMinutes
          : undefined;
    try {
      const created = await deps.createSupportSession({ label, persistent, ttlMinutes });
      sendJson(res, 200, { ok: true, ...created });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : "support_create_failed" });
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/dashboard/api/support/rename") {
    if (!requireActionGuard(req, res, url, deps)) return true;
    if (!deps.renameSupportSession) {
      sendJson(res, 501, { error: "support_unavailable" });
      return true;
    }
    const body = await readJsonBodyOrRespond(req, res);
    if (!body) return true;
    const target = typeof body.sessionIdOrDeviceId === "string" ? body.sessionIdOrDeviceId.trim() : "";
    const label = typeof body.label === "string" ? body.label.trim().slice(0, 120) : "";
    if (!target || !label) {
      sendJson(res, 400, { error: "invalid_target_or_label" });
      return true;
    }
    try {
      const result = await deps.renameSupportSession(target, label);
      sendJson(res, result.ok ? 200 : 404, result);
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : "support_rename_failed" });
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/dashboard/api/support/revoke") {
    if (!requireActionGuard(req, res, url, deps)) return true;
    if (!deps.revokeSupportSession) {
      sendJson(res, 501, { error: "support_unavailable" });
      return true;
    }
    const body = await readJsonBodyOrRespond(req, res);
    if (!body) return true;
    const target = typeof body.sessionIdOrDeviceId === "string" ? body.sessionIdOrDeviceId.trim() : "";
    if (!target) {
      sendJson(res, 400, { error: "invalid_target" });
      return true;
    }
    try {
      const result = await deps.revokeSupportSession(target, "revoked_from_dashboard");
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : "support_revoke_failed" });
    }
    return true;
  }

  if (method === "GET" && url.pathname === "/dashboard/api/ssh-targets") {
    if (!requireDashboardSession(req, res, deps)) return true;
    if (!deps.listSshTargets) {
      sendJson(res, 501, { error: "ssh_targets_unavailable" });
      return true;
    }
    sendJson(res, 200, deps.listSshTargets());
    return true;
  }

  if (method === "POST" && url.pathname === "/dashboard/api/ssh-targets") {
    if (!requireActionGuard(req, res, url, deps)) return true;
    if (!deps.saveSshTarget) {
      sendJson(res, 501, { error: "ssh_targets_unavailable" });
      return true;
    }
    const body = await readJsonBodyOrRespond(req, res);
    if (!body) return true;
    try {
      const result = await deps.saveSshTarget(body as unknown as SshTargetSaveParams);
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : "ssh_target_save_failed" });
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/dashboard/api/ssh-targets/test") {
    if (!requireActionGuard(req, res, url, deps)) return true;
    if (!deps.testSshTarget) {
      sendJson(res, 501, { error: "ssh_targets_unavailable" });
      return true;
    }
    const body = await readJsonBodyOrRespond(req, res);
    if (!body) return true;
    const target = typeof body.idOrDeviceId === "string" ? body.idOrDeviceId.trim() : "";
    if (!target) {
      sendJson(res, 400, { error: "invalid_target" });
      return true;
    }
    const viaNode = typeof body.viaNode === "string" && body.viaNode.trim() ? body.viaNode.trim() : undefined;
    try {
      const result = await deps.testSshTarget(target, viaNode);
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : "ssh_target_test_failed" });
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/dashboard/api/ssh-targets/delete") {
    if (!requireActionGuard(req, res, url, deps)) return true;
    if (!deps.deleteSshTarget) {
      sendJson(res, 501, { error: "ssh_targets_unavailable" });
      return true;
    }
    const body = await readJsonBodyOrRespond(req, res);
    if (!body) return true;
    const target = typeof body.idOrDeviceId === "string" ? body.idOrDeviceId.trim() : "";
    if (!target) {
      sendJson(res, 400, { error: "invalid_target" });
      return true;
    }
    try {
      const result = await deps.deleteSshTarget(target);
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : "ssh_target_delete_failed" });
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/dashboard/api/ssh-targets/sync-keys") {
    if (!requireActionGuard(req, res, url, deps)) return true;
    if (!deps.syncSshTargetKeys) {
      sendJson(res, 501, { error: "ssh_targets_unavailable" });
      return true;
    }
    let body: Record<string, unknown> = {};
    try {
      body = await readJsonBody(req);
    } catch {}
    const idOrDeviceId =
      typeof body.idOrDeviceId === "string" && body.idOrDeviceId.trim()
        ? body.idOrDeviceId.trim()
        : undefined;
    const force = Boolean(body.force);
    try {
      const result = await deps.syncSshTargetKeys({ idOrDeviceId, force });
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : "ssh_key_sync_failed" });
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/dashboard/api/cluster/sync-repos") {
    if (!requireActionGuard(req, res, url, deps)) return true;
    if (!deps.syncClusterRepos) {
      sendJson(res, 501, { error: "repo_sync_unavailable" });
      return true;
    }
    try {
      const result = await deps.syncClusterRepos();
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : "repo_sync_failed" });
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/dashboard/api/device/role") {
    const session = requireActionGuard(req, res, url, deps);
    if (!session) return true;
    if (!deps.switchDeviceRole) {
      sendJson(res, 501, { ok: false, error: "role_switch_unavailable" });
      return true;
    }
    const body = await readJsonBodyOrRespond(req, res);
    if (!body) return true;
    const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
    const targetRole = body.targetRole === "both" || body.targetRole === "agent" ? body.targetRole : null;
    const dryRun = body.dryRun === true;
    if (!deviceId || !targetRole) {
      sendJson(res, 400, { ok: false, error: "invalid_params", message: "deviceId and targetRole ('both' or 'agent') are required." });
      return true;
    }
    try {
      const result = await deps.switchDeviceRole({
        deviceId,
        targetRole,
        dryRun,
        actorEmail: session.email
      });
      sendJson(res, result.status, result);
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : "role_switch_failed" });
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/dashboard/api/incidents/archive") {
    if (!requireActionGuard(req, res, url, deps)) return true;
    try {
      const result = archiveIncidentsFile(deps.logDir);
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : "incidents_archive_failed"
      });
    }
    return true;
  }

  return false;
}

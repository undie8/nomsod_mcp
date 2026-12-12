import http from "node:http";
import { URL } from "node:url";
import type { AgentHub } from "../gateway/agent-hub.js";
import type { SshTargetSaveParams } from "../shared/ssh-target-types.js";
import type { RelayEventType, RelayMessageLevel } from "../shared/relay-types.js";
import type { SupportSessionCreateResult } from "../shared/support-types.js";
import { isUpstreamToolAllowed, type UpstreamFileBase64Field } from "../shared/upstream-mcp-types.js";
import type { ClusterMonitor } from "./cluster-consistency.js";
import type { ClusterEventBus } from "./cluster-events.js";
import type { ClusterSecretsStore } from "./cluster-secrets-store.js";
import { mapControlErrorStatus, safeEqualString } from "./cluster-sync-utils.js";
import type { EnrollmentPlatform, EnrollmentService } from "./enrollment.js";
import type { ClusterMemoryStore } from "./memory-store.js";
import type { PeerListener } from "./peer-listener.js";
import type { ClusterProfileStore } from "./profile-store.js";
import type { ClusterRelayStore } from "./relay-store.js";
import type { RuntimeManager } from "./runtime-manager.js";
import { type ClusterSessionStore, parseSessionGetQuery } from "./session-store.js";
import type { ClusterSshMeshStore } from "./ssh-mesh-store.js";
import type { ClusterSshTargetStore } from "./ssh-target-store.js";
import { psSingleQuote, readJsonBody, sendJson } from "./supervisor-helpers.js";
import type { SupportLiveDevice } from "./support-cluster-coordinator.js";
import { type SupportSessionStore, toPublicSupportSessionView } from "./support-sessions.js";
import type { TempMediaStore } from "./temp-media.js";
import {
  type ClusterUpstreamMcpStore,
  type RemoteFileChunkResponse,
  callHttpUpstreamMcp,
  resolveUpstreamFileBase64Fields
} from "./upstream-mcp-store.js";

export interface ControlHttpServerDeps {
  controlKey: string;
  controlPort: number;
  nodeName: string;
  publicBase: string;
  clusterId: string;
  version: string;
  getLocalTunnelReady: () => boolean;
  hub: AgentHub;
  enrollment: EnrollmentService;
  tempMedia: TempMediaStore;
  runtimeManager: RuntimeManager;
  profileStore: ClusterProfileStore;
  sessionStore: ClusterSessionStore;
  memoryStore: ClusterMemoryStore;
  sshMeshStore: ClusterSshMeshStore;
  sshTargetStore: ClusterSshTargetStore;
  upstreamMcpStore: ClusterUpstreamMcpStore;
  relayStore: ClusterRelayStore;
  clusterSecretsStore: ClusterSecretsStore;
  supportSessions: SupportSessionStore;
  clusterMonitor: ClusterMonitor;
  getPeerListenerStatus: () => ReturnType<PeerListener["status"]>;
  clusterEventBus: ClusterEventBus;
  fetchPeerSupportDevices: () => Promise<SupportLiveDevice[]>;
  buildVirtualSshDevices: () => Array<Record<string, unknown> & { deviceId: string }>;
  dispatchSshTargetRequest: (
    targetDeviceId: string,
    method: string,
    params: unknown,
    timeoutMs?: number,
    viaNode?: string
  ) => Promise<unknown>;
  forwardSupportRequestToPeers: (
    targetDeviceId: string,
    method: string,
    params: unknown,
    timeoutMs?: number
  ) => Promise<unknown>;
  getSshTargetSetupCommands: () => unknown;
  syncSshTargetKeys: (opts: { idOrDeviceId?: string; force?: boolean }) => Promise<unknown>;
  syncSupportSessionsWithPeers: () => Promise<unknown>;
  renameSupportSessionAcrossCluster: (id: string, label: string) => Promise<{ ok: boolean }>;
  endSupportSessionAcrossCluster: (id: string, reason?: string) => Promise<{ ok: boolean }>;
}

export function createControlHttpServer(deps: ControlHttpServerDeps): http.Server {
  const {
    controlKey,
    controlPort,
    nodeName,
    publicBase,
    clusterId,
    version,
    getLocalTunnelReady,
    hub,
    enrollment,
    tempMedia,
    runtimeManager,
    profileStore,
    sessionStore,
    memoryStore,
    sshMeshStore,
    sshTargetStore,
    upstreamMcpStore,
    relayStore,
    clusterSecretsStore,
    supportSessions,
    clusterMonitor,
    getPeerListenerStatus,
    clusterEventBus,
    fetchPeerSupportDevices,
    buildVirtualSshDevices,
    dispatchSshTargetRequest,
    forwardSupportRequestToPeers,
    getSshTargetSetupCommands,
    syncSshTargetKeys,
    syncSupportSessionsWithPeers,
    renameSupportSessionAcrossCluster,
    endSupportSessionAcrossCluster
  } = deps;

  return http.createServer(async (req, res) => {
    const providedKey = typeof req.headers["x-nomsod-control-key"] === "string"
      ? req.headers["x-nomsod-control-key"]
      : "";
    if (!safeEqualString(providedKey, controlKey)) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
  
    let url: URL;
    try {
      url = new URL(req.url || "/", `http://127.0.0.1:${controlPort}`);
    } catch {
      sendJson(res, 400, { error: "invalid_url" });
      return;
    }
  
    try {
      if (req.method === "GET" && url.pathname === "/devices") {
        const localDevices: SupportLiveDevice[] = hub.listDevices().map(d =>
          d.isSupportGuest ? { ...d, hostNode: nodeName } : d
        );
        const localIds = new Set(localDevices.map(d => d.deviceId));
        const peerSupportDevices = await fetchPeerSupportDevices();
        const merged = [...localDevices];
        for (const peerDev of peerSupportDevices) {
          if (!localIds.has(peerDev.deviceId)) {
            localIds.add(peerDev.deviceId);
            merged.push(peerDev);
          }
        }
        for (const sshDev of buildVirtualSshDevices()) {
          if (!localIds.has(sshDev.deviceId)) {
            localIds.add(sshDev.deviceId);
            merged.push(sshDev as unknown as SupportLiveDevice);
          }
        }
        sendJson(res, 200, { devices: merged });
        return;
      }
  
      if (req.method === "GET" && url.pathname === "/jobs") {
        const devices = hub.listDevices().filter(d => d.online);
        const results = await Promise.all(
          devices.map(async d => {
            try {
              const resJobs = (await hub.request(d.deviceId, "job.list", undefined, 3000)) as { jobs?: unknown[] };
              return { deviceId: d.deviceId, hostname: d.hostname, jobs: resJobs?.jobs || [] };
            } catch {
              return { deviceId: d.deviceId, hostname: d.hostname, jobs: [] };
            }
          })
        );
        sendJson(res, 200, { ok: true, devicesCount: devices.length, devices: results });
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/enrollment/invite") {
        const body = await readJsonBody(req, 16 * 1024);
        const platformRaw = String(body.platform || "any").toLowerCase();
        const platform: EnrollmentPlatform =
          platformRaw === "windows" || platformRaw === "macos" ? platformRaw : "any";
        const ttlSeconds = typeof body.ttlSeconds === "number" ? body.ttlSeconds : 600;
        sendJson(res, 200, enrollment.createInvite(platform, ttlSeconds));
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/request") {
        const body = await readJsonBody(req);
        const targetDeviceId = String(body.deviceId || "");
        const method = String(body.method || body.action || "");
        const timeoutMs = typeof body.timeoutMs === "number" ? body.timeoutMs : undefined;
        const result = targetDeviceId.startsWith("ssh_")
          ? await dispatchSshTargetRequest(targetDeviceId, method, body.params, timeoutMs)
          : targetDeviceId.startsWith("support_") && !hub.hasDevice(targetDeviceId)
            ? await forwardSupportRequestToPeers(targetDeviceId, method, body.params, timeoutMs)
            : await hub.request(targetDeviceId, method, body.params, timeoutMs);
        sendJson(res, 200, { result });
        return;
      }
  
      if (req.method === "GET" && url.pathname === "/ssh-targets") {
        sendJson(res, 200, {
          targets: sshTargetStore.listTargets(),
          setupCommands: getSshTargetSetupCommands()
        });
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/ssh-targets") {
        const body = await readJsonBody(req, 32 * 1024);
        const target = await sshTargetStore.saveTarget(body as SshTargetSaveParams);
        sendJson(res, 200, {
          ok: true,
          target,
          setupCommands: getSshTargetSetupCommands()
        });
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/ssh-targets/test") {
        const body = await readJsonBody(req, 16 * 1024);
        const idOrDeviceId = String(body.idOrDeviceId || body.id || body.deviceId || "").trim();
        if (!idOrDeviceId) {
          sendJson(res, 400, { error: "idOrDeviceId is required" });
          return;
        }
        const viaNode = typeof body.viaNode === "string" && body.viaNode.trim() ? body.viaNode.trim() : undefined;
        const probe = await dispatchSshTargetRequest(idOrDeviceId, "ssh.probe", {}, 20_000, viaNode);
        sendJson(res, 200, probe);
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/ssh-targets/delete") {
        const body = await readJsonBody(req, 16 * 1024);
        const idOrDeviceId = String(body.idOrDeviceId || body.id || body.deviceId || "").trim();
        if (!idOrDeviceId) {
          sendJson(res, 400, { error: "idOrDeviceId is required" });
          return;
        }
        const deleted = await sshTargetStore.deleteTarget(idOrDeviceId);
        sendJson(res, 200, { ok: deleted.deleted, id: deleted.id, deviceId: `ssh_${deleted.id}` });
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/ssh-targets/sync-keys") {
        const body = await readJsonBody(req, 16 * 1024);
        const idOrDeviceId =
          typeof body.idOrDeviceId === "string" && body.idOrDeviceId.trim()
            ? body.idOrDeviceId.trim()
            : undefined;
        const force = Boolean(body.force);
        const summary = await syncSshTargetKeys({ idOrDeviceId, force });
        sendJson(res, 200, summary);
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/support/sessions") {
        const body = await readJsonBody(req, 32 * 1024);
        const { session, redeemToken } = await supportSessions.createSession({
          label: typeof body.label === "string" ? body.label : undefined,
          persistent: typeof body.persistent === "boolean" ? body.persistent : undefined,
          ttlMinutes:
            body.ttlMinutes === null
              ? null
              : typeof body.ttlMinutes === "number"
                ? body.ttlMinutes
                : undefined
        });
        void syncSupportSessionsWithPeers();
        const encodedToken = encodeURIComponent(redeemToken);
        const cmdUrl = `${publicBase}/support/${encodedToken}/NomsodSupport.cmd`;
        const ps1Url = `${publicBase}/support/${encodedToken}/run.ps1`;
        const responseBody: SupportSessionCreateResult = {
          sessionId: session.sessionId,
          deviceId: session.deviceId,
          label: session.label,
          persistent: session.persistent,
          supportMode: session.persistent ? "persistent" : "ephemeral",
          status: session.status,
          originNode: session.originNode,
          redeemExpiresAt: new Date(session.redeemExpiresAtMs).toISOString(),
          expiresAt: session.expiresAtMs !== null ? new Date(session.expiresAtMs).toISOString() : null,
          cmdUrl,
          ps1Url,
          oneLiner: `irm '${psSingleQuote(ps1Url)}' | iex`
        };
        sendJson(res, 200, responseBody);
        return;
      }
  
      if (req.method === "GET" && url.pathname === "/support/sessions") {
        const liveByDeviceId = new Map<
          string,
          { online: boolean; hostNode?: string; sessionType?: "interactive" | "service_session0" }
        >();
        for (const dev of hub.listDevices()) {
          if (!dev.isSupportGuest) continue;
          liveByDeviceId.set(dev.deviceId, {
            online: dev.online,
            hostNode: nodeName,
            sessionType: dev.sessionType
          });
        }
        const peerSupportDevices = await fetchPeerSupportDevices();
        for (const dev of peerSupportDevices) {
          if (!liveByDeviceId.has(dev.deviceId) || dev.online) {
            liveByDeviceId.set(dev.deviceId, {
              online: dev.online,
              hostNode: dev.hostNode,
              sessionType: dev.sessionType
            });
          }
        }
        const sessions = supportSessions.listSessions().map(rec =>
          toPublicSupportSessionView(rec, liveByDeviceId.get(rec.deviceId) ?? { online: false })
        );
        sendJson(res, 200, { sessions });
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/support/sessions/rename") {
        const body = await readJsonBody(req, 32 * 1024);
        const id = String(body.sessionIdOrDeviceId || body.sessionId || body.deviceId || "");
        const label = typeof body.label === "string" ? body.label : "";
        const renamed = await renameSupportSessionAcrossCluster(id, label);
        sendJson(res, renamed.ok ? 200 : 404, renamed);
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/support/sessions/end") {
        const body = await readJsonBody(req, 32 * 1024);
        const id = String(body.sessionIdOrDeviceId || body.sessionId || body.deviceId || "");
        const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : undefined;
        const ended = await endSupportSessionAcrossCluster(id, reason);
        sendJson(res, ended.ok ? 200 : 404, ended);
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/temp-media") {
        const body = await readJsonBody(req, 20 * 1024 * 1024);
        const created = tempMedia.create({
          base64: String(body.base64 || ""),
          mimeType: String(body.mimeType || "image/png"),
          ttlSeconds: typeof body.ttlSeconds === "number" ? body.ttlSeconds : undefined,
          maxViews: typeof body.maxViews === "number" ? body.maxViews : undefined,
          filename: typeof body.filename === "string" ? body.filename : undefined
        });
        sendJson(res, 200, created);
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/reload") {
        sendJson(res, 200, await runtimeManager.reload());
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/rollback") {
        sendJson(res, 200, await runtimeManager.rollback());
        return;
      }
  
      if (req.method === "GET" && url.pathname === "/profile/context") {
        const maxPolicyBytesRaw = Number(url.searchParams.get("maxPolicyBytes") || "");
        const maxSkillsRaw = Number(url.searchParams.get("maxSkills") || "");
        sendJson(
          res,
          200,
          await profileStore.getGlobalContext({
            maxPolicyBytes: Number.isFinite(maxPolicyBytesRaw) && maxPolicyBytesRaw > 0 ? maxPolicyBytesRaw : undefined,
            maxSkills: Number.isFinite(maxSkillsRaw) && maxSkillsRaw > 0 ? maxSkillsRaw : undefined
          })
        );
        return;
      }
  
      if (req.method === "GET" && url.pathname === "/profile/skill") {
        const name = url.searchParams.get("name") || "";
        const file = url.searchParams.get("file") || undefined;
        sendJson(res, 200, await profileStore.readGlobalSkill(name, file));
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/profile/policy") {
        const body = await readJsonBody(req, 1024 * 1024);
        if (typeof body.content !== "string") {
          sendJson(res, 400, { error: "Invalid content: expected string" });
          return;
        }
        sendJson(
          res,
          200,
          await profileStore.saveGlobalPolicy({
            content: body.content,
            expectedSha256: typeof body.expectedSha256 === "string" ? body.expectedSha256 : undefined
          })
        );
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/profile/skill") {
        const body = await readJsonBody(req, 1024 * 1024);
        if (typeof body.name !== "string" || typeof body.content !== "string") {
          sendJson(res, 400, { error: "Invalid name or content: expected string" });
          return;
        }
        sendJson(
          res,
          200,
          await profileStore.saveGlobalSkill({
            name: body.name,
            content: body.content,
            file: typeof body.file === "string" ? body.file : undefined,
            expectedSha256: typeof body.expectedSha256 === "string" ? body.expectedSha256 : undefined
          })
        );
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/profile/skill/delete") {
        const body = await readJsonBody(req, 64 * 1024);
        sendJson(
          res,
          200,
          await profileStore.deleteGlobalSkill({
            name: String(body.name || ""),
            file: typeof body.file === "string" ? body.file : undefined
          })
        );
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/profile/sync") {
        sendJson(res, 200, await profileStore.syncWithPeers());
        return;
      }
  
      if (req.method === "GET" && url.pathname === "/sessions") {
        const statusRaw = url.searchParams.get("status") || undefined;
        const status =
          statusRaw === "active" || statusRaw === "done" || statusRaw === "all"
            ? statusRaw
            : undefined;
        const tag = url.searchParams.get("tag") || undefined;
        const accountEmail = url.searchParams.get("accountEmail") || undefined;
        const chatPlatform = url.searchParams.get("chatPlatform") || undefined;
        const repo = url.searchParams.get("repo") || undefined;
        const device = url.searchParams.get("device") || undefined;
        const queryText = url.searchParams.get("query") || undefined;
        const limitRaw = Number(url.searchParams.get("limit") || "");
        sendJson(
          res,
          200,
          await sessionStore.listSessions({
            status,
            tag,
            accountEmail,
            chatPlatform,
            repo,
            device,
            query: queryText,
            limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined
          })
        );
        return;
      }
  
      if (req.method === "GET" && url.pathname === "/sessions/get") {
        sendJson(res, 200, await sessionStore.getSession(parseSessionGetQuery(url)));
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/sessions/checkpoint") {
        const body = await readJsonBody(req, 2 * 1024 * 1024);
        const checkpointNote = typeof body.checkpointNote === "string" ? body.checkpointNote : undefined;
        const saved = await sessionStore.saveSessionCheckpoint({
          sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
          title: typeof body.title === "string" ? body.title : undefined,
          tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
          addTags: Array.isArray(body.addTags) ? body.addTags.map(String) : undefined,
          relatedRepos: Array.isArray(body.relatedRepos) ? body.relatedRepos.map(String) : undefined,
          devices: Array.isArray(body.devices) ? body.devices.map(String) : undefined,
          summary: typeof body.summary === "string" ? body.summary : undefined,
          currentState: typeof body.currentState === "string" ? body.currentState : undefined,
          decisions: Array.isArray(body.decisions) ? body.decisions.map(String) : undefined,
          appendDecisions: Array.isArray(body.appendDecisions) ? body.appendDecisions.map(String) : undefined,
          nextSteps: Array.isArray(body.nextSteps) ? body.nextSteps.map(String) : undefined,
          appendNextSteps: Array.isArray(body.appendNextSteps) ? body.appendNextSteps.map(String) : undefined,
          checkpointNote,
          reopen: body.reopen === true,
          accountEmail: typeof body.accountEmail === "string" ? body.accountEmail : undefined,
          chatPlatform: typeof body.chatPlatform === "string" ? body.chatPlatform : undefined,
          chatTitle: typeof body.chatTitle === "string" ? body.chatTitle : undefined,
          conversationUrl: typeof body.conversationUrl === "string" ? body.conversationUrl : undefined,
          relatedMemoryIds: Array.isArray(body.relatedMemoryIds) ? body.relatedMemoryIds.map(String) : undefined,
          expectedSha256: typeof body.expectedSha256 === "string" ? body.expectedSha256 : undefined
        });
        sendJson(res, 200, saved);
        void (async () => {
          try {
            const detail = await sessionStore.getSession({ sessionId: saved.sessionId, mode: "compact" });
            if (detail.session) {
              const fallbackEnv = await clusterSecretsStore.getDecryptedMap();
              await relayStore.notifySessionEvent("session.checkpoint", detail.session, checkpointNote, fallbackEnv);
            }
          } catch {}
        })();
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/sessions/close") {
        const body = await readJsonBody(req, 512 * 1024);
        const finalNote = typeof body.finalNote === "string" ? body.finalNote : undefined;
        const closed = await sessionStore.closeSession({
          sessionId: String(body.sessionId || ""),
          summary: typeof body.summary === "string" ? body.summary : undefined,
          finalNote
        });
        sendJson(res, 200, closed);
        void (async () => {
          try {
            const detail = await sessionStore.getSession({ sessionId: closed.sessionId, mode: "compact" });
            if (detail.session) {
              const fallbackEnv = await clusterSecretsStore.getDecryptedMap();
              await relayStore.notifySessionEvent("session.close", detail.session, finalNote, fallbackEnv);
            }
          } catch {}
        })();
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/sessions/sync") {
        sendJson(res, 200, await sessionStore.syncWithPeers());
        return;
      }
  
      if (req.method === "GET" && url.pathname === "/memories") {
        const queryText = url.searchParams.get("query") || undefined;
        const category = url.searchParams.get("category") || undefined;
        const tag = url.searchParams.get("tag") || undefined;
        const accountEmail = url.searchParams.get("accountEmail") || undefined;
        const limitRaw = Number(url.searchParams.get("limit") || "");
        const includeContentParam = (url.searchParams.get("includeContent") || "").toLowerCase();
        const includeContent = includeContentParam === "1" || includeContentParam === "true";
        sendJson(
          res,
          200,
          await memoryStore.searchMemories({
            query: queryText,
            category,
            tag,
            accountEmail,
            limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined,
            includeContent
          })
        );
        return;
      }
  
      if (req.method === "GET" && url.pathname === "/memories/get") {
        const memoryId = url.searchParams.get("memoryId") || "";
        const includeHistoryParam = (url.searchParams.get("includeHistory") || "").toLowerCase();
        const includeHistory = includeHistoryParam === "1" || includeHistoryParam === "true";
        const revision = url.searchParams.get("revision") || undefined;
        sendJson(res, 200, await memoryStore.getMemory({ memoryId, includeHistory, revision }));
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/memories/save") {
        const body = await readJsonBody(req, 512 * 1024);
        sendJson(
          res,
          200,
          await memoryStore.saveMemory({
            memoryId: typeof body.memoryId === "string" ? body.memoryId : undefined,
            title: typeof body.title === "string" ? body.title : "",
            category: typeof body.category === "string" ? body.category : undefined,
            tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
            content: typeof body.content === "string" ? body.content : "",
            expectedSha256: typeof body.expectedSha256 === "string" ? body.expectedSha256 : undefined,
            accountEmail: typeof body.accountEmail === "string" ? body.accountEmail : undefined,
            chatPlatform: typeof body.chatPlatform === "string" ? body.chatPlatform : undefined,
            sourceSessionId: typeof body.sourceSessionId === "string" ? body.sourceSessionId : undefined,
            lastVerifiedAtMs: typeof body.lastVerifiedAtMs === "number" ? body.lastVerifiedAtMs : undefined,
            expiresAtMs: typeof body.expiresAtMs === "number" ? body.expiresAtMs : undefined,
            bump: body.bump === "minor" || body.bump === "major" ? body.bump : undefined,
            changeNote: typeof body.changeNote === "string" ? body.changeNote : undefined
          })
        );
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/memories/delete") {
        const body = await readJsonBody(req, 64 * 1024);
        sendJson(
          res,
          200,
          await memoryStore.deleteMemory({
            memoryId: String(body.memoryId || "")
          })
        );
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/memories/sync") {
        sendJson(res, 200, await memoryStore.syncWithPeers());
        return;
      }
  
      if (req.method === "GET" && url.pathname === "/ssh-mesh/status") {
        sendJson(res, 200, {
          ...sshMeshStore.status(),
          nodes: sshMeshStore.listNodes(true)
        });
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/ssh-mesh/revoke") {
        const body = await readJsonBody(req);
        sendJson(res, 200, await sshMeshStore.revokeNode(String(body.deviceId || "")));
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/ssh-mesh/sync") {
        sendJson(res, 200, await sshMeshStore.syncWithPeers());
        return;
      }
  
      if (req.method === "GET" && url.pathname === "/cluster-secrets") {
        sendJson(res, 200, {
          status: clusterSecretsStore.status(),
          secrets: await clusterSecretsStore.list()
        });
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/cluster-secrets/set") {
        const body = await readJsonBody(req, 64 * 1024);
        sendJson(
          res,
          200,
          await clusterSecretsStore.set(String(body.key || ""), String(body.value || ""))
        );
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/cluster-secrets/delete") {
        const body = await readJsonBody(req, 16 * 1024);
        sendJson(res, 200, await clusterSecretsStore.delete(String(body.key || "")));
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/cluster-secrets/import-from-dotenv") {
        const body = await readJsonBody(req, 32 * 1024);
        const keys = Array.isArray(body.keys) ? body.keys.map(String) : undefined;
        sendJson(res, 200, await clusterSecretsStore.importFromDotEnv(keys));
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/cluster-secrets/sync") {
        sendJson(res, 200, await clusterSecretsStore.syncWithPeers());
        return;
      }
  
      if (req.method === "GET" && url.pathname === "/upstream-mcps") {
        sendJson(res, 200, {
          status: upstreamMcpStore.status(),
          clusterSecrets: clusterSecretsStore.status(),
          mcps: await upstreamMcpStore.list()
        });
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/upstream-mcps/save") {
        const body = await readJsonBody(req, 128 * 1024);
        sendJson(
          res,
          200,
          await upstreamMcpStore.save({
            id: String(body.id || ""),
            name: typeof body.name === "string" ? body.name : undefined,
            description: typeof body.description === "string" ? body.description : undefined,
            transport: body.transport === "http" ? "http" : body.transport === "stdio" ? "stdio" : ("" as any),
            enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
            command: typeof body.command === "string" ? body.command : undefined,
            args: Array.isArray(body.args) ? body.args.map(String) : undefined,
            url: typeof body.url === "string" ? body.url : undefined,
            headers:
              body.headers && typeof body.headers === "object" && !Array.isArray(body.headers)
                ? (body.headers as Record<string, string>)
                : undefined,
            env:
              body.env && typeof body.env === "object" && !Array.isArray(body.env)
                ? (body.env as Record<string, string>)
                : undefined,
            idleTimeoutMs: typeof body.idleTimeoutMs === "number" ? body.idleTimeoutMs : undefined,
            allowedTools: Array.isArray(body.allowedTools) ? body.allowedTools.map(String) : undefined,
            disabledTools: Array.isArray(body.disabledTools) ? body.disabledTools.map(String) : undefined,
            tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined
          })
        );
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/upstream-mcps/toggle") {
        const body = await readJsonBody(req, 32 * 1024);
        sendJson(res, 200, await upstreamMcpStore.setEnabled(String(body.id || ""), body.enabled !== false));
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/upstream-mcps/delete") {
        const body = await readJsonBody(req, 32 * 1024);
        sendJson(res, 200, await upstreamMcpStore.delete(String(body.id || "")));
        return;
      }
  
      if (
        req.method === "POST" &&
        (url.pathname === "/upstream-mcps/tools" ||
          url.pathname === "/upstream-mcps/describe" ||
          url.pathname === "/upstream-mcps/call" ||
          url.pathname === "/upstream-mcps/stop")
      ) {
        const body = await readJsonBody(
          req,
          url.pathname === "/upstream-mcps/call" ? 80 * 1024 * 1024 : 512 * 1024
        );
        const mcpId = String(body.mcpId || body.id || "").trim();
        const record = await upstreamMcpStore.get(mcpId);
        if (!record) {
          sendJson(res, 404, { error: `Upstream MCP not found: ${mcpId}` });
          return;
        }
        if (url.pathname === "/upstream-mcps/stop") {
          if (record.transport !== "stdio") {
            sendJson(res, 200, { ok: true, mcpId, note: "HTTP upstream MCPs are stateless; nothing to stop." });
            return;
          }
          const targetDeviceId =
            typeof body.deviceId === "string" && body.deviceId.trim()
              ? body.deviceId.trim()
              : hub.listDevices().find(d => d.online && !d.isSupportGuest)?.deviceId;
          if (!targetDeviceId) {
            sendJson(res, 400, { error: "No online device available to stop stdio MCP." });
            return;
          }
          const stopped = await hub.request(targetDeviceId, "upstream_mcp.close", { id: record.id }, 15_000);
          sendJson(res, 200, stopped);
          return;
        }
        if (!record.enabled) {
          sendJson(res, 400, { error: `Upstream MCP "${record.id}" is disabled. Enable it first.` });
          return;
        }
        const timeoutMs = typeof body.timeoutMs === "number" ? body.timeoutMs : 60_000;
        if (record.transport === "http") {
          const fallbackEnv = await clusterSecretsStore.getDecryptedMap();
          if (url.pathname === "/upstream-mcps/tools") {
            const tools = await callHttpUpstreamMcp(record, "list_tools", { timeoutMs, fallbackEnv });
            sendJson(res, 200, { mcpId: record.id, transport: "http", tools });
            return;
          }
          if (url.pathname === "/upstream-mcps/describe") {
            const tool = await callHttpUpstreamMcp(record, "describe_tool", {
              toolName: String(body.toolName || ""),
              timeoutMs,
              fallbackEnv
            });
            sendJson(res, 200, { mcpId: record.id, found: Boolean(tool), tool });
            return;
          }
          const httpToolName = String(body.toolName || "");
          if (!isUpstreamToolAllowed(record, httpToolName)) {
            sendJson(res, 403, {
              error: `Tool "${httpToolName}" is blocked by upstream MCP "${record.id}" tool filter policy.`
            });
            return;
          }
          const baseArgs =
            body.arguments && typeof body.arguments === "object" && !Array.isArray(body.arguments)
              ? (body.arguments as Record<string, unknown>)
              : {};
          const fileBase64Fields = Array.isArray(body.fileBase64Fields)
            ? (body.fileBase64Fields as UpstreamFileBase64Field[])
            : undefined;
          const resolvedArgs = await resolveUpstreamFileBase64Fields({
            baseArgs,
            fields: fileBase64Fields,
            defaultDeviceId:
              typeof body.deviceId === "string" && body.deviceId.trim() ? body.deviceId.trim() : undefined,
            readRemoteChunk: async (devId, filePath, offset, length) =>
              (await hub.request(
                devId,
                "fs.read_chunk",
                { path: filePath, offset, length },
                60_000
              )) as RemoteFileChunkResponse
          });
          const result = await callHttpUpstreamMcp(record, "call_tool", {
            toolName: String(body.toolName || ""),
            arguments: resolvedArgs,
            timeoutMs,
            fallbackEnv
          });
          sendJson(res, 200, result);
          return;
        }
  
        // stdio transport runs lazily on target device
        const targetDeviceId =
          typeof body.deviceId === "string" && body.deviceId.trim()
            ? body.deviceId.trim()
            : hub.listDevices().find(d => d.online && !d.isSupportGuest)?.deviceId;
        if (!targetDeviceId) {
          sendJson(res, 400, { error: "No online device available to run stdio upstream MCP." });
          return;
        }
        const specPayload = {
          id: record.id,
          command: record.command,
          args: record.args,
          env: record.env,
          idleTimeoutMs: record.idleTimeoutMs,
          timeoutMs
        };
        const agentTimeout = Math.min(200_000, Math.max(15_000, timeoutMs + 10_000));
        if (url.pathname === "/upstream-mcps/tools") {
          const resTools = (await hub.request(targetDeviceId, "upstream_mcp.list_tools", specPayload, agentTimeout)) as any;
          const rawTools = Array.isArray(resTools?.tools) ? resTools.tools : [];
          const filteredTools = rawTools.filter(
            (t: any) => typeof t?.name === "string" && isUpstreamToolAllowed(record, t.name)
          );
          sendJson(res, 200, { mcpId: record.id, transport: "stdio", deviceId: targetDeviceId, tools: filteredTools });
          return;
        }
        if (url.pathname === "/upstream-mcps/describe") {
          const requestedToolName = String(body.toolName || "");
          if (!isUpstreamToolAllowed(record, requestedToolName)) {
            sendJson(res, 200, { mcpId: record.id, deviceId: targetDeviceId, found: false, tool: null });
            return;
          }
          const resDesc = await hub.request(
            targetDeviceId,
            "upstream_mcp.describe_tool",
            { ...specPayload, toolName: requestedToolName },
            agentTimeout
          );
          sendJson(res, 200, { mcpId: record.id, deviceId: targetDeviceId, ...(resDesc as object) });
          return;
        }
        const stdioToolName = String(body.toolName || "");
        if (!isUpstreamToolAllowed(record, stdioToolName)) {
          sendJson(res, 403, {
            error: `Tool "${stdioToolName}" is blocked by upstream MCP "${record.id}" tool filter policy.`
          });
          return;
        }
        const stdioBaseArgs =
          body.arguments && typeof body.arguments === "object" && !Array.isArray(body.arguments)
            ? (body.arguments as Record<string, unknown>)
            : {};
        const stdioFileBase64Fields = Array.isArray(body.fileBase64Fields)
          ? (body.fileBase64Fields as UpstreamFileBase64Field[])
          : undefined;
        const stdioResolvedArgs = await resolveUpstreamFileBase64Fields({
          baseArgs: stdioBaseArgs,
          fields: stdioFileBase64Fields,
          defaultDeviceId:
            typeof body.deviceId === "string" && body.deviceId.trim()
              ? body.deviceId.trim()
              : targetDeviceId,
          readRemoteChunk: async (devId, filePath, offset, length) =>
            (await hub.request(
              devId,
              "fs.read_chunk",
              { path: filePath, offset, length },
              60_000
            )) as RemoteFileChunkResponse
        });
        const resCall = await hub.request(
          targetDeviceId,
          "upstream_mcp.call_tool",
          {
            ...specPayload,
            toolName: String(body.toolName || ""),
            arguments: stdioResolvedArgs
          },
          agentTimeout
        );
        sendJson(res, 200, resCall);
        return;
      }
  
      if (req.method === "GET" && url.pathname === "/relays") {
        sendJson(res, 200, {
          status: relayStore.status(),
          relays: await relayStore.list()
        });
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/relays/save") {
        const body = await readJsonBody(req, 128 * 1024);
        sendJson(
          res,
          200,
          await relayStore.save({
            id: String(body.id || ""),
            name: typeof body.name === "string" ? body.name : undefined,
            description: typeof body.description === "string" ? body.description : undefined,
            provider: body.provider === "telegram" ? "telegram" : body.provider === "webhook" ? "webhook" : ("" as any),
            enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
            events: Array.isArray(body.events) ? (body.events.map(String) as RelayEventType[]) : undefined,
            config:
              body.config && typeof body.config === "object" && !Array.isArray(body.config)
                ? (body.config as Record<string, string>)
                : undefined,
            headers:
              body.headers && typeof body.headers === "object" && !Array.isArray(body.headers)
                ? (body.headers as Record<string, string>)
                : undefined,
            tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined
          })
        );
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/relays/toggle") {
        const body = await readJsonBody(req, 32 * 1024);
        sendJson(res, 200, await relayStore.setEnabled(String(body.id || ""), body.enabled !== false));
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/relays/delete") {
        const body = await readJsonBody(req, 32 * 1024);
        sendJson(res, 200, await relayStore.delete(String(body.id || "")));
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/relays/test") {
        const body = await readJsonBody(req, 32 * 1024);
        const fallbackEnv = await clusterSecretsStore.getDecryptedMap();
        sendJson(
          res,
          200,
          await relayStore.testRelay(
            String(body.id || ""),
            fallbackEnv,
            typeof body.accountEmail === "string" ? body.accountEmail : undefined
          )
        );
        return;
      }
  
      if (req.method === "POST" && url.pathname === "/relays/send") {
        const body = await readJsonBody(req, 128 * 1024);
        const fallbackEnv = await clusterSecretsStore.getDecryptedMap();
        const levelRaw = typeof body.level === "string" ? body.level : undefined;
        const level: RelayMessageLevel | undefined =
          levelRaw === "info" || levelRaw === "success" || levelRaw === "warn" || levelRaw === "error"
            ? levelRaw
            : undefined;
        sendJson(
          res,
          200,
          await relayStore.sendMessage(
            {
              relayId: typeof body.relayId === "string" ? body.relayId : undefined,
              event: typeof body.event === "string" ? (body.event as RelayEventType) : "manual",
              title: typeof body.title === "string" ? body.title : undefined,
              summary: typeof body.summary === "string" ? body.summary : undefined,
              text: typeof body.text === "string" ? body.text : undefined,
              level,
              sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
              accountEmail: typeof body.accountEmail === "string" ? body.accountEmail : undefined,
              chatPlatform: typeof body.chatPlatform === "string" ? body.chatPlatform : undefined,
              chatTitle: typeof body.chatTitle === "string" ? body.chatTitle : undefined,
              conversationUrl: typeof body.conversationUrl === "string" ? body.conversationUrl : undefined,
              devices: Array.isArray(body.devices) ? body.devices.map(String) : undefined,
              timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined
            },
            fallbackEnv
          )
        );
        return;
      }
  
      if (req.method === "GET" && url.pathname === "/cluster/health") {
        const devices = hub.listDevices().filter(d => !d.isSupportGuest);
        const onlineDevices = devices.filter(d => d.online);
        const profileSt = profileStore.status();
        const sessionsSt = sessionStore.status();
        const memoriesSt = memoryStore.status();
        const sshMeshSt = sshMeshStore.status();
        const sshTargetsSt = sshTargetStore.status();
        const upstreamMcpsSt = upstreamMcpStore.status();
        const relaysSt = relayStore.status();
        const secretsSt = clusterSecretsStore.status();
        const runtimeSt = runtimeManager.status();
        const alerts: string[] = [];
  
        if (!getLocalTunnelReady()) alerts.push("Cloudflare tunnel is not ready");
        if (!runtimeSt.active?.alive) alerts.push("Active gateway runtime is not alive");
        if (profileSt.lastSyncError) alerts.push(`Profile sync error: ${profileSt.lastSyncError}`);
        if (sessionsSt.lastSyncError) alerts.push(`Session sync error: ${sessionsSt.lastSyncError}`);
        if (memoriesSt.lastSyncError) alerts.push(`Memory sync error: ${memoriesSt.lastSyncError}`);
        if (sshMeshSt.lastSyncError) alerts.push(`SSH Mesh sync error: ${sshMeshSt.lastSyncError}`);
        if (sshTargetsSt.lastSyncError) alerts.push(`SSH Targets sync error: ${sshTargetsSt.lastSyncError}`);
        if (upstreamMcpsSt.lastSyncError) alerts.push(`Upstream MCP sync error: ${upstreamMcpsSt.lastSyncError}`);
        if (relaysSt.lastSyncError) alerts.push(`Relay sync error: ${relaysSt.lastSyncError}`);
        if (secretsSt.lastSyncError) alerts.push(`Secrets sync error: ${secretsSt.lastSyncError}`);
  
        const onlineVersions = Array.from(
          new Set(onlineDevices.map(d => d.version).filter(Boolean))
        );
        if (onlineVersions.length > 1) {
          const msg = `Version mismatch across online nodes: ${onlineVersions.join(", ")}`;
          alerts.push(msg);
          void clusterEventBus.emitAlert({
            key: `version-mismatch:${onlineVersions.slice().sort().join(",")}`,
            title: "Cluster Version Mismatch",
            summary: msg,
            level: "warn",
            devices: onlineDevices.map(d => d.displayName),
            dashboardUrl: `${publicBase}/dashboard`
          });
        }
        const offlineDevices = devices.filter(d => !d.online);
        if (offlineDevices.length > 0) {
          alerts.push(`Offline node(s): ${offlineDevices.map(d => d.displayName).join(", ")}`);
        }
  
        const ok = alerts.length === 0;
        const summaryLine = ok
          ? `Cluster: ${onlineDevices.length}/${devices.length} online | ${profileSt.skillCount} skills, ${sessionsSt.totalSessions} sess, ${memoriesSt.totalMemories} mem | OK`
          : `Cluster: ${onlineDevices.length}/${devices.length} online | ${alerts.length} alert(s)`;
  
        const detailLines = [
          `Node: ${nodeName} (Cluster: ${clusterId})`,
          `Tunnel: ${getLocalTunnelReady() ? "Ready" : "Not Ready"} | Runtime: ${runtimeSt.active?.alive ? "Alive" : "Down"}`,
          "",
          `Devices (${onlineDevices.length}/${devices.length} online):`,
          ...devices.map(
            d => `  - ${d.displayName} (${d.platform}/${d.arch}) v${d.version || "?"} [${d.online ? "ONLINE" : "OFFLINE"}]`
          ),
          "",
          "Cluster Stores:",
          `  - Profile: ${profileSt.skillCount} skills (${profileSt.lastSyncError ? "ERR: " + profileSt.lastSyncError : "OK"})`,
          `  - Sessions: ${sessionsSt.activeSessions} active / ${sessionsSt.totalSessions} total (${sessionsSt.lastSyncError ? "ERR: " + sessionsSt.lastSyncError : "OK"})`,
          `  - Memories: ${memoriesSt.totalMemories} items (${memoriesSt.lastSyncError ? "ERR: " + memoriesSt.lastSyncError : "OK"})`,
          `  - SSH Mesh: ${sshMeshSt.activeNodes} active nodes (${sshMeshSt.lastSyncError ? "ERR: " + sshMeshSt.lastSyncError : "OK"})`,
          `  - SSH Targets: ${sshTargetsSt.onlineTargets}/${sshTargetsSt.totalTargets} online (${sshTargetsSt.lastSyncError ? "ERR: " + sshTargetsSt.lastSyncError : "OK"})`,
          `  - Upstream MCPs: ${upstreamMcpsSt.enabledMcps}/${upstreamMcpsSt.totalMcps} enabled (${upstreamMcpsSt.lastSyncError ? "ERR: " + upstreamMcpsSt.lastSyncError : "OK"})`,
          `  - Relays: ${relaysSt.enabledRelays}/${relaysSt.totalRelays} enabled (${relaysSt.lastSyncError ? "ERR: " + relaysSt.lastSyncError : "OK"})`,
          `  - Secrets: ${secretsSt.totalSecrets} keys (${secretsSt.lastSyncError ? "ERR: " + secretsSt.lastSyncError : "OK"})`
        ];
        if (alerts.length > 0) {
          detailLines.push("", "Alerts:", ...alerts.map(a => `  ! ${a}`));
        }
  
        sendJson(res, 200, {
          ok,
          nodeName,
          clusterId,
          onlineDevices: onlineDevices.length,
          totalDevices: devices.length,
          tunnelReady: getLocalTunnelReady(),
          alerts,
          summaryLine,
          detailText: detailLines.join("\n")
        });
        return;
      }
  
      if (req.method === "GET" && url.pathname === "/runtime") {
        const cluster = clusterMonitor.current();
        sendJson(res, 200, {
          supervisorPid: process.pid,
          peer: getPeerListenerStatus(),
          cluster,
          meshExpectedNodes: 1 + cluster.expectedPeers,
          meshOnlinePeers: cluster.onlinePeers,
          profile: profileStore.status(),
          sessions: sessionStore.status(),
          memories: memoryStore.status(),
          sshMesh: sshMeshStore.status(),
          sshTargets: sshTargetStore.status(),
          upstreamMcps: upstreamMcpStore.status(),
          relays: relayStore.status(),
          secrets: clusterSecretsStore.status(),
          recentAlerts: clusterEventBus.recentAlerts(10),
          tunnelReady: getLocalTunnelReady(),
          ...runtimeManager.status()
        });
        return;
      }
  
      sendJson(res, 404, { error: "not_found" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendJson(res, mapControlErrorStatus(error), { error: message });
    }
  });
}

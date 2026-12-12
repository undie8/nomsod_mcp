import type { IncomingMessage, ServerResponse } from "node:http";
import type { URL } from "node:url";
import { ALLOWED_RELAY_EVENTS, type RelayEventType, type RelayMessageLevel } from "../shared/relay-types.js";
import type { ClusterSecretsStore } from "./cluster-secrets-store.js";
import type { ClusterMemoryStore } from "./memory-store.js";
import type { ClusterProfileStore } from "./profile-store.js";
import type { ClusterRelayStore } from "./relay-store.js";
import { type ClusterSessionStore, parseSessionGetQuery } from "./session-store.js";
import type { ClusterSshMeshStore } from "./ssh-mesh-store.js";
import { readJsonBody, sendJson } from "./supervisor-helpers.js";

export interface ControlStoreRoutesDeps {
  profileStore: ClusterProfileStore;
  sessionStore: ClusterSessionStore;
  memoryStore: ClusterMemoryStore;
  sshMeshStore: ClusterSshMeshStore;
  relayStore: ClusterRelayStore;
  clusterSecretsStore: ClusterSecretsStore;
}

export async function handleControlStoreRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: ControlStoreRoutesDeps
): Promise<boolean> {
  const {
    profileStore,
    sessionStore,
    memoryStore,
    sshMeshStore,
    relayStore,
    clusterSecretsStore
  } = deps;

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
    return true;
  }

  if (req.method === "GET" && url.pathname === "/profile/skill") {
    const name = url.searchParams.get("name") || "";
    const file = url.searchParams.get("file") || undefined;
    sendJson(res, 200, await profileStore.readGlobalSkill(name, file));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/profile/policy") {
    const body = await readJsonBody(req, 1024 * 1024);
    if (typeof body.content !== "string") {
      sendJson(res, 400, { error: "Invalid content: expected string" });
      return true;
    }
    sendJson(
      res,
      200,
      await profileStore.saveGlobalPolicy({
        content: body.content,
        expectedSha256: typeof body.expectedSha256 === "string" ? body.expectedSha256 : undefined
      })
    );
    return true;
  }

  if (req.method === "POST" && url.pathname === "/profile/skill") {
    const body = await readJsonBody(req, 1024 * 1024);
    if (typeof body.name !== "string" || typeof body.content !== "string") {
      sendJson(res, 400, { error: "Invalid name or content: expected string" });
      return true;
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
    return true;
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
    return true;
  }

  if (req.method === "POST" && url.pathname === "/profile/sync") {
    sendJson(res, 200, await profileStore.syncWithPeers());
    return true;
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
    return true;
  }

  if (req.method === "GET" && url.pathname === "/sessions/get") {
    sendJson(res, 200, await sessionStore.getSession(parseSessionGetQuery(url)));
    return true;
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
    return true;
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
    return true;
  }

  if (req.method === "POST" && url.pathname === "/sessions/sync") {
    sendJson(res, 200, await sessionStore.syncWithPeers());
    return true;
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
    return true;
  }

  if (req.method === "GET" && url.pathname === "/memories/get") {
    const memoryId = url.searchParams.get("memoryId") || "";
    const includeHistoryParam = (url.searchParams.get("includeHistory") || "").toLowerCase();
    const includeHistory = includeHistoryParam === "1" || includeHistoryParam === "true";
    const revision = url.searchParams.get("revision") || undefined;
    sendJson(res, 200, await memoryStore.getMemory({ memoryId, includeHistory, revision }));
    return true;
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
    return true;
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
    return true;
  }

  if (req.method === "POST" && url.pathname === "/memories/sync") {
    sendJson(res, 200, await memoryStore.syncWithPeers());
    return true;
  }

  if (req.method === "GET" && url.pathname === "/ssh-mesh/status") {
    sendJson(res, 200, {
      ...sshMeshStore.status(),
      nodes: sshMeshStore.listNodes(true)
    });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/ssh-mesh/revoke") {
    const body = await readJsonBody(req);
    sendJson(res, 200, await sshMeshStore.revokeNode(String(body.deviceId || "")));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/ssh-mesh/sync") {
    sendJson(res, 200, await sshMeshStore.syncWithPeers());
    return true;
  }

  if (req.method === "GET" && url.pathname === "/cluster-secrets") {
    sendJson(res, 200, {
      status: clusterSecretsStore.status(),
      secrets: await clusterSecretsStore.list()
    });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/cluster-secrets/set") {
    const body = await readJsonBody(req, 64 * 1024);
    sendJson(
      res,
      200,
      await clusterSecretsStore.set(String(body.key || ""), String(body.value || ""))
    );
    return true;
  }

  if (req.method === "POST" && url.pathname === "/cluster-secrets/delete") {
    const body = await readJsonBody(req, 16 * 1024);
    sendJson(res, 200, await clusterSecretsStore.delete(String(body.key || "")));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/cluster-secrets/import-from-dotenv") {
    const body = await readJsonBody(req, 32 * 1024);
    const keys = Array.isArray(body.keys) ? body.keys.map(String) : undefined;
    sendJson(res, 200, await clusterSecretsStore.importFromDotEnv(keys));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/cluster-secrets/sync") {
    sendJson(res, 200, await clusterSecretsStore.syncWithPeers());
    return true;
  }

  if (req.method === "GET" && url.pathname === "/relays") {
    sendJson(res, 200, {
      status: relayStore.status(),
      relays: await relayStore.list()
    });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/relays/save") {
    const body = await readJsonBody(req, 128 * 1024);
    if (body.provider !== "telegram" && body.provider !== "webhook") {
      sendJson(res, 400, { error: "Relay provider must be 'telegram' or 'webhook'." });
      return true;
    }
    const provider: "telegram" | "webhook" = body.provider;
    let validatedEvents: RelayEventType[] | undefined;
    if (body.events !== undefined) {
      if (!Array.isArray(body.events)) {
        sendJson(res, 400, { error: "Relay events must be an array of valid event types." });
        return true;
      }
      const nextEvents: RelayEventType[] = [];
      for (const rawEv of body.events) {
        const ev = String(rawEv);
        if (!ALLOWED_RELAY_EVENTS.has(ev as RelayEventType)) {
          sendJson(res, 400, {
            error: `Invalid relay event '${ev}'. Allowed: ${[...ALLOWED_RELAY_EVENTS].join(", ")}.`
          });
          return true;
        }
        nextEvents.push(ev as RelayEventType);
      }
      validatedEvents = nextEvents;
    }
    sendJson(
      res,
      200,
      await relayStore.save({
        id: String(body.id || ""),
        name: typeof body.name === "string" ? body.name : undefined,
        description: typeof body.description === "string" ? body.description : undefined,
        provider,
        enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
        events: validatedEvents,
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
    return true;
  }

  if (req.method === "POST" && url.pathname === "/relays/toggle") {
    const body = await readJsonBody(req, 32 * 1024);
    sendJson(res, 200, await relayStore.setEnabled(String(body.id || ""), body.enabled !== false));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/relays/delete") {
    const body = await readJsonBody(req, 32 * 1024);
    sendJson(res, 200, await relayStore.delete(String(body.id || "")));
    return true;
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
    return true;
  }

  if (req.method === "POST" && url.pathname === "/relays/send") {
    const body = await readJsonBody(req, 128 * 1024);
    const fallbackEnv = await clusterSecretsStore.getDecryptedMap();
    const levelRaw = typeof body.level === "string" ? body.level : undefined;
    const level: RelayMessageLevel | undefined =
      levelRaw === "info" || levelRaw === "success" || levelRaw === "warn" || levelRaw === "error"
        ? levelRaw
        : undefined;
    const eventRaw = typeof body.event === "string" ? body.event.trim() : "";
    if (eventRaw && !ALLOWED_RELAY_EVENTS.has(eventRaw as RelayEventType)) {
      sendJson(res, 400, {
        error: `Invalid relay event '${eventRaw}'. Allowed: ${[...ALLOWED_RELAY_EVENTS].join(", ")}.`
      });
      return true;
    }
    const validatedEvent: RelayEventType = eventRaw ? (eventRaw as RelayEventType) : "manual";
    sendJson(
      res,
      200,
      await relayStore.sendMessage(
        {
          relayId: typeof body.relayId === "string" ? body.relayId : undefined,
          event: validatedEvent,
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
    return true;
  }

  return false;
}

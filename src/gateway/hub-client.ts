import type {
  GlobalContextResult,
  GlobalPolicyWriteParams,
  GlobalPolicyWriteResult,
  GlobalSkillDeleteParams,
  GlobalSkillDeleteResult,
  GlobalSkillReadResult,
  GlobalSkillWriteParams,
  GlobalSkillWriteResult
} from "../shared/profile-types.js";
import type {
  SessionCloseParams,
  SessionCloseResult,
  SessionGetParams,
  SessionGetResult,
  SessionListParams,
  SessionListResult,
  SessionSaveParams,
  SessionSaveResult
} from "../shared/session-types.js";
import type {
  MemoryDeleteParams,
  MemoryDeleteResult,
  MemoryGetParams,
  MemoryGetResult,
  MemorySaveParams,
  MemorySaveResult,
  MemorySearchParams,
  MemorySearchResult
} from "../shared/memory-types.js";
import type {
  CoordinationTaskDeleteParams,
  CoordinationTaskDeleteResult,
  CoordinationTaskListParams,
  CoordinationTaskListResult,
  CoordinationTaskUpsertParams,
  CoordinationTaskUpsertResult,
  FileLockAcquireParams,
  FileLockAcquireResult,
  FileLockListParams,
  FileLockListResult,
  FileLockReleaseParams,
  FileLockReleaseResult
} from "../shared/coordination-types.js";
import type {
  UpstreamFileBase64Field,
  UpstreamMcpRecord,
  UpstreamMcpSaveParams
} from "../shared/upstream-mcp-types.js";
import type {
  RelayListItem,
  RelaySaveParams,
  RelaySendParams,
  RelaySendResult
} from "../shared/relay-types.js";
import type {
  SupportSessionCreateParams,
  SupportSessionCreateResult,
  SupportSessionEndParams,
  SupportSessionEndResult,
  SupportSessionRenameParams,
  SupportSessionRenameResult,
  SupportSessionListResult
} from "../shared/support-types.js";
import type {
  SshTargetKeySyncSummary,
  SshTargetProbeResult,
  SshTargetRecord,
  SshTargetSaveParams,
  SshTargetSetupCommands
} from "../shared/ssh-target-types.js";

export interface TempMediaCreateParams {
  base64: string;
  mimeType: string;
  ttlSeconds?: number;
  maxViews?: number;
  filename?: string;
}

export interface TempMediaResult {
  token: string;
  url: string;
  mimeType: string;
  bytes: number;
  expiresAt: number;
  ttlSeconds: number;
}

export interface ComputerHub {
  listDevices(): Promise<unknown> | unknown;
  request(deviceId: string, method: string, params?: unknown, timeoutMs?: number): Promise<unknown>;
  createTempMedia?(params: TempMediaCreateParams): Promise<TempMediaResult>;
  getGlobalContext?(params?: { maxPolicyBytes?: number; maxSkills?: number }): Promise<GlobalContextResult>;
  readGlobalSkill?(params: { name: string; file?: string }): Promise<GlobalSkillReadResult>;
  saveGlobalPolicy?(params: GlobalPolicyWriteParams): Promise<GlobalPolicyWriteResult>;
  saveGlobalSkill?(params: GlobalSkillWriteParams): Promise<GlobalSkillWriteResult>;
  deleteGlobalSkill?(params: GlobalSkillDeleteParams): Promise<GlobalSkillDeleteResult>;
  syncGlobalProfile?(): Promise<{ peersReached: number; applied: number }>;
  listSessions?(params?: SessionListParams): Promise<SessionListResult>;
  getSession?(params?: SessionGetParams): Promise<SessionGetResult>;
  saveSessionCheckpoint?(params: SessionSaveParams): Promise<SessionSaveResult>;
  closeSession?(params: SessionCloseParams): Promise<SessionCloseResult>;
  searchMemories?(params?: MemorySearchParams): Promise<MemorySearchResult>;
  getMemory?(params: MemoryGetParams): Promise<MemoryGetResult>;
  saveMemory?(params: MemorySaveParams): Promise<MemorySaveResult>;
  deleteMemory?(params: MemoryDeleteParams): Promise<MemoryDeleteResult>;
  listUpstreamMcps?(): Promise<{ mcps: UpstreamMcpRecord[] }>;
  saveUpstreamMcp?(params: UpstreamMcpSaveParams): Promise<unknown>;
  setUpstreamMcpEnabled?(params: { id: string; enabled: boolean }): Promise<unknown>;
  deleteUpstreamMcp?(params: { id: string }): Promise<unknown>;
  upstreamMcpListTools?(params: { mcpId: string; deviceId?: string; timeoutMs?: number }): Promise<unknown>;
  upstreamMcpDescribeTool?(params: { mcpId: string; toolName: string; deviceId?: string; timeoutMs?: number }): Promise<unknown>;
  upstreamMcpCallTool?(params: {
    mcpId: string;
    toolName: string;
    arguments?: Record<string, unknown>;
    fileBase64Fields?: UpstreamFileBase64Field[];
    deviceId?: string;
    timeoutMs?: number;
  }): Promise<unknown>;
  upstreamMcpStop?(params: { mcpId: string; deviceId?: string }): Promise<unknown>;
  listRelays?(): Promise<{ relays: RelayListItem[] }>;
  saveRelay?(params: RelaySaveParams): Promise<unknown>;
  setRelayEnabled?(params: { id: string; enabled: boolean }): Promise<unknown>;
  deleteRelay?(params: { id: string }): Promise<unknown>;
  testRelay?(params: { id: string; accountEmail?: string }): Promise<unknown>;
  sendRelayMessage?(params: RelaySendParams): Promise<RelaySendResult>;
  createSupportSession?(params?: SupportSessionCreateParams): Promise<SupportSessionCreateResult>;
  listSupportSessions?(): Promise<SupportSessionListResult>;
  endSupportSession?(params: SupportSessionEndParams): Promise<SupportSessionEndResult>;
  renameSupportSession?(params: SupportSessionRenameParams): Promise<SupportSessionRenameResult>;
  listSshTargets?(): Promise<{ targets: SshTargetRecord[]; setupCommands: SshTargetSetupCommands }>;
  saveSshTarget?(params: SshTargetSaveParams): Promise<{ ok: boolean; target: SshTargetRecord; setupCommands: SshTargetSetupCommands }>;
  testSshTarget?(params: { idOrDeviceId: string; viaNode?: string }): Promise<SshTargetProbeResult>;
  deleteSshTarget?(params: { idOrDeviceId: string }): Promise<{ ok: boolean; id: string; deviceId: string }>;
  syncSshTargetKeys?(params?: { idOrDeviceId?: string; force?: boolean }): Promise<SshTargetKeySyncSummary>;
  reloadRuntime?(): Promise<unknown>;
  rollbackRuntime?(): Promise<unknown>;
  runtimeStatus?(): Promise<unknown>;
  listFileLocks?(params?: FileLockListParams): Promise<FileLockListResult>;
  acquireFileLock?(params: FileLockAcquireParams): Promise<FileLockAcquireResult>;
  releaseFileLock?(params: FileLockReleaseParams): Promise<FileLockReleaseResult>;
  listCoordinationTasks?(params?: CoordinationTaskListParams): Promise<CoordinationTaskListResult>;
  upsertCoordinationTask?(params: CoordinationTaskUpsertParams): Promise<CoordinationTaskUpsertResult>;
  deleteCoordinationTask?(params: CoordinationTaskDeleteParams): Promise<CoordinationTaskDeleteResult>;
}

export class RemoteComputerHub implements ComputerHub {
  constructor(
    private readonly controlBase: string,
    private readonly controlKey: string
  ) {}

  private async call<T = Record<string, unknown>>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(new URL(path, this.controlBase), {
      ...init,
      headers: {
        "content-type": "application/json",
        "x-nomsod-control-key": this.controlKey,
        ...(init?.headers || {})
      },
      signal: AbortSignal.timeout(330_000)
    });

    const text = await response.text();
    let body: unknown;
    try { body = text ? JSON.parse(text) : {}; }
    catch { body = { error: text || `HTTP ${response.status}` }; }

    if (!response.ok) {
      const errObj = body && typeof body === "object" ? (body as Record<string, unknown>) : null;
      if (response.status === 404 && errObj?.error === "not_found") {
        throw new Error(
          `Supervisor control route not found (${path}). The runtime may have reloaded ahead of an older supervisor process; restart the supervisor service and retry.`
        );
      }
      const errMsg =
        (typeof errObj?.error === "string" && errObj.error) ||
        (typeof errObj?.message === "string" && errObj.message) ||
        `Control request failed: HTTP ${response.status}`;
      throw new Error(errMsg);
    }
    return body as T;
  }

  async listDevices(): Promise<unknown> {
    const result = await this.call("/devices");
    return result.devices || [];
  }

  async request(deviceId: string, method: string, params?: unknown, timeoutMs?: number): Promise<unknown> {
    const result = await this.call("/request", {
      method: "POST",
      body: JSON.stringify({ deviceId, method, params, timeoutMs })
    });
    return result.result;
  }

  async createTempMedia(params: TempMediaCreateParams): Promise<TempMediaResult> {
    return this.call("/temp-media", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async getGlobalContext(params?: { maxPolicyBytes?: number; maxSkills?: number }): Promise<GlobalContextResult> {
    const query = new URLSearchParams();
    if (params?.maxPolicyBytes !== undefined) query.set("maxPolicyBytes", String(params.maxPolicyBytes));
    if (params?.maxSkills !== undefined) query.set("maxSkills", String(params.maxSkills));
    const qs = query.toString();
    return this.call(`/profile/context${qs ? `?${qs}` : ""}`);
  }

  async readGlobalSkill(params: { name: string; file?: string }): Promise<GlobalSkillReadResult> {
    const query = new URLSearchParams({ name: params.name });
    if (params.file) query.set("file", params.file);
    return this.call(`/profile/skill?${query.toString()}`);
  }

  async saveGlobalPolicy(params: GlobalPolicyWriteParams): Promise<GlobalPolicyWriteResult> {
    return this.call("/profile/policy", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async saveGlobalSkill(params: GlobalSkillWriteParams): Promise<GlobalSkillWriteResult> {
    return this.call("/profile/skill", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async deleteGlobalSkill(params: GlobalSkillDeleteParams): Promise<GlobalSkillDeleteResult> {
    return this.call("/profile/skill/delete", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async syncGlobalProfile(): Promise<{ peersReached: number; applied: number }> {
    return this.call("/profile/sync", { method: "POST", body: "{}" });
  }

  async listSessions(params?: SessionListParams): Promise<SessionListResult> {
    const query = new URLSearchParams();
    if (params?.status) query.set("status", params.status);
    if (params?.tag) query.set("tag", params.tag);
    if (params?.accountEmail) query.set("accountEmail", params.accountEmail);
    if (params?.chatPlatform) query.set("chatPlatform", params.chatPlatform);
    if (params?.repo) query.set("repo", params.repo);
    if (params?.device) query.set("device", params.device);
    if (params?.query) query.set("query", params.query);
    if (params?.sinceMs !== undefined) query.set("sinceMs", String(params.sinceMs));
    if (params?.untilMs !== undefined) query.set("untilMs", String(params.untilMs));
    if (params?.limit !== undefined) query.set("limit", String(params.limit));
    const qs = query.toString();
    return this.call(`/sessions${qs ? `?${qs}` : ""}`);
  }

  async getSession(params?: SessionGetParams): Promise<SessionGetResult> {
    const query = new URLSearchParams();
    if (params?.sessionId) query.set("sessionId", params.sessionId);
    if (params?.mode) query.set("mode", params.mode);
    if (params?.checkpointLimit !== undefined) {
      query.set("checkpointLimit", String(params.checkpointLimit));
    }
    if (params?.checkpointOffset !== undefined) {
      query.set("checkpointOffset", String(params.checkpointOffset));
    }
    const qs = query.toString();
    return this.call(`/sessions/get${qs ? `?${qs}` : ""}`);
  }

  async saveSessionCheckpoint(params: SessionSaveParams): Promise<SessionSaveResult> {
    return this.call("/sessions/checkpoint", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async closeSession(params: SessionCloseParams): Promise<SessionCloseResult> {
    return this.call("/sessions/close", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async searchMemories(params?: MemorySearchParams): Promise<MemorySearchResult> {
    const query = new URLSearchParams();
    if (params?.query) query.set("query", params.query);
    if (params?.category) query.set("category", params.category);
    if (params?.tag) query.set("tag", params.tag);
    if (params?.accountEmail) query.set("accountEmail", params.accountEmail);
    if (params?.observationType) query.set("observationType", params.observationType);
    if (params?.needsReview !== undefined) query.set("needsReview", params.needsReview ? "1" : "0");
    if (params?.sinceMs !== undefined) query.set("sinceMs", String(params.sinceMs));
    if (params?.untilMs !== undefined) query.set("untilMs", String(params.untilMs));
    if (params?.limit !== undefined) query.set("limit", String(params.limit));
    if (params?.includeContent) query.set("includeContent", "1");
    const qs = query.toString();
    return this.call(`/memories${qs ? `?${qs}` : ""}`);
  }

  async getMemory(params: MemoryGetParams): Promise<MemoryGetResult> {
    const query = new URLSearchParams({ memoryId: params.memoryId });
    if (params.includeHistory) query.set("includeHistory", "1");
    if (params.revision) query.set("revision", params.revision);
    return this.call(`/memories/get?${query.toString()}`);
  }

  async saveMemory(params: MemorySaveParams): Promise<MemorySaveResult> {
    return this.call("/memories/save", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async deleteMemory(params: MemoryDeleteParams): Promise<MemoryDeleteResult> {
    return this.call("/memories/delete", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async listUpstreamMcps(): Promise<{ mcps: UpstreamMcpRecord[] }> {
    return this.call("/upstream-mcps");
  }

  async saveUpstreamMcp(params: UpstreamMcpSaveParams): Promise<unknown> {
    return this.call("/upstream-mcps/save", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async setUpstreamMcpEnabled(params: { id: string; enabled: boolean }): Promise<unknown> {
    return this.call("/upstream-mcps/toggle", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async deleteUpstreamMcp(params: { id: string }): Promise<unknown> {
    return this.call("/upstream-mcps/delete", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async upstreamMcpListTools(params: { mcpId: string; deviceId?: string; timeoutMs?: number }): Promise<unknown> {
    return this.call("/upstream-mcps/tools", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async upstreamMcpDescribeTool(params: { mcpId: string; toolName: string; deviceId?: string; timeoutMs?: number }): Promise<unknown> {
    return this.call("/upstream-mcps/describe", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async upstreamMcpCallTool(params: {
    mcpId: string;
    toolName: string;
    arguments?: Record<string, unknown>;
    fileBase64Fields?: UpstreamFileBase64Field[];
    deviceId?: string;
    timeoutMs?: number;
  }): Promise<unknown> {
    return this.call("/upstream-mcps/call", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async upstreamMcpStop(params: { mcpId: string; deviceId?: string }): Promise<unknown> {
    return this.call("/upstream-mcps/stop", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async listRelays(): Promise<{ relays: RelayListItem[] }> {
    return this.call("/relays");
  }

  async saveRelay(params: RelaySaveParams): Promise<unknown> {
    return this.call("/relays/save", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async setRelayEnabled(params: { id: string; enabled: boolean }): Promise<unknown> {
    return this.call("/relays/toggle", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async deleteRelay(params: { id: string }): Promise<unknown> {
    return this.call("/relays/delete", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async testRelay(params: { id: string; accountEmail?: string }): Promise<unknown> {
    return this.call("/relays/test", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async sendRelayMessage(params: RelaySendParams): Promise<RelaySendResult> {
    return this.call("/relays/send", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async createSupportSession(params?: SupportSessionCreateParams): Promise<SupportSessionCreateResult> {
    return this.call("/support/sessions", {
      method: "POST",
      body: JSON.stringify(params || {})
    });
  }

  async listSupportSessions(): Promise<SupportSessionListResult> {
    return this.call("/support/sessions");
  }

  async endSupportSession(params: SupportSessionEndParams): Promise<SupportSessionEndResult> {
    return this.call("/support/sessions/end", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async renameSupportSession(params: SupportSessionRenameParams): Promise<SupportSessionRenameResult> {
    return this.call("/support/sessions/rename", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async listSshTargets(): Promise<{ targets: SshTargetRecord[]; setupCommands: SshTargetSetupCommands }> {
    return this.call("/ssh-targets");
  }

  async saveSshTarget(params: SshTargetSaveParams): Promise<{ ok: boolean; target: SshTargetRecord; setupCommands: SshTargetSetupCommands }> {
    return this.call("/ssh-targets", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async testSshTarget(params: { idOrDeviceId: string; viaNode?: string }): Promise<SshTargetProbeResult> {
    return this.call("/ssh-targets/test", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async deleteSshTarget(params: { idOrDeviceId: string }): Promise<{ ok: boolean; id: string; deviceId: string }> {
    return this.call("/ssh-targets/delete", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async syncSshTargetKeys(params?: {
    idOrDeviceId?: string;
    force?: boolean;
  }): Promise<SshTargetKeySyncSummary> {
    return this.call("/ssh-targets/sync-keys", {
      method: "POST",
      body: JSON.stringify(params || {})
    });
  }

  async reloadRuntime(): Promise<unknown> {
    return this.call("/reload", { method: "POST", body: "{}" });
  }

  async rollbackRuntime(): Promise<unknown> {
    return this.call("/rollback", { method: "POST", body: "{}" });
  }

  async runtimeStatus(): Promise<unknown> {
    return this.call("/runtime");
  }

  async listFileLocks(params?: FileLockListParams): Promise<FileLockListResult> {
    const query = new URLSearchParams();
    if (params?.owner) query.set("owner", params.owner);
    if (params?.sessionId) query.set("sessionId", params.sessionId);
    if (params?.pathPrefix) query.set("pathPrefix", params.pathPrefix);
    const qs = query.toString();
    return this.call(`/coordination/locks${qs ? `?${qs}` : ""}`);
  }

  async acquireFileLock(params: FileLockAcquireParams): Promise<FileLockAcquireResult> {
    return this.call("/coordination/locks/acquire", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async releaseFileLock(params: FileLockReleaseParams): Promise<FileLockReleaseResult> {
    return this.call("/coordination/locks/release", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async listCoordinationTasks(params?: CoordinationTaskListParams): Promise<CoordinationTaskListResult> {
    const query = new URLSearchParams();
    if (params?.convoyId) query.set("convoyId", params.convoyId);
    if (params?.status) query.set("status", params.status);
    if (params?.assignee) query.set("assignee", params.assignee);
    if (params?.sessionId) query.set("sessionId", params.sessionId);
    if (params?.readyOnly) query.set("readyOnly", "1");
    if (params?.limit !== undefined) query.set("limit", String(params.limit));
    const qs = query.toString();
    return this.call(`/coordination/tasks${qs ? `?${qs}` : ""}`);
  }

  async upsertCoordinationTask(params: CoordinationTaskUpsertParams): Promise<CoordinationTaskUpsertResult> {
    return this.call("/coordination/tasks/upsert", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }

  async deleteCoordinationTask(params: CoordinationTaskDeleteParams): Promise<CoordinationTaskDeleteResult> {
    return this.call("/coordination/tasks/delete", {
      method: "POST",
      body: JSON.stringify(params)
    });
  }
}

import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentHub } from "../gateway/agent-hub.js";
import type { ClusterSshMeshStore } from "./ssh-mesh-store.js";
import type { ClusterSshTargetStore } from "./ssh-target-store.js";
import {
  buildSshKeySetupCommands,
  computeClusterKeysHash,
  normalizeOpenSshPublicKey,
  type SshTargetKeySyncItemResult,
  type SshTargetKeySyncSummary,
  type SshTargetProbeResult,
  type SshTargetSetupCommands
} from "../shared/ssh-target-types.js";

export interface SshTargetDispatcherDeps {
  nodeName: string;
  hub: AgentHub;
  sshMeshStore: ClusterSshMeshStore;
  sshTargetStore: ClusterSshTargetStore;
}

export interface SshTargetDispatcher {
  getClusterSshKeys: () => { activeKeys: string[]; revokedKeys: string[]; keysHash: string };
  getSshTargetSetupCommands: () => SshTargetSetupCommands;
  dispatchSshTargetRequest: (
    targetDeviceId: string,
    method: string,
    params: unknown,
    timeoutMs?: number,
    overrideViaNode?: string
  ) => Promise<unknown>;
  syncSshTargetKeys: (opts?: { idOrDeviceId?: string; force?: boolean }) => Promise<SshTargetKeySyncSummary>;
  scheduleSshTargetKeySync: (delayMs?: number) => void;
  startPeriodicProbes: (intervalMs?: number) => void;
  runPeriodicProbeSweep: (minAgeMs?: number) => Promise<void>;
  clearTimers: () => void;
}

export function computeNodeStaggerMs(name: string, maxStaggerMs = 15_000): number {
  let hash = 2166136261;
  for (let i = 0; i < name.length; i++) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % Math.max(1, maxStaggerMs);
}

export function isSshRelayFailoverError(msg: string, method?: string): boolean {
  const m = msg.toLowerCase();
  const isSshAuthMethod = method === "ssh.probe" || method === "ssh.sync_keys";
  return (
    m.includes("permission denied (") ||
    (isSshAuthMethod && m.includes("permission denied")) ||
    m.includes("connection timed out") ||
    m.includes("operation timed out") ||
    m.includes("timed out") ||
    m.includes("connection refused") ||
    m.includes("no route to host") ||
    m.includes("network is unreachable") ||
    m.includes("host is down") ||
    m.includes("could not resolve") ||
    m.includes("connection reset") ||
    m.includes("econnrefused") ||
    m.includes("econnreset") ||
    m.includes("ehostunreach") ||
    m.includes("etimedout") ||
    m.includes("agent offline") ||
    m.includes("device is offline") ||
    m.includes("device disconnected") ||
    m.includes("device not connected")
  );
}

export function createSshTargetDispatcher(deps: SshTargetDispatcherDeps): SshTargetDispatcher {
  const { nodeName, hub, sshMeshStore, sshTargetStore } = deps;

  let sshKeySyncInFlight = false;
  let sshKeySyncPending = false;
  let sshKeySyncDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let sshProbeTimer: ReturnType<typeof setInterval> | null = null;
  let sshProbeInFlight = false;
  const sshTargetSyncLocks = new Map<string, Promise<SshTargetKeySyncItemResult>>();

  function getClusterSshKeys(): { activeKeys: string[]; revokedKeys: string[]; keysHash: string } {
    const activeByBody = new Map<string, string>();
    const revokedByBody = new Map<string, string>();
    const addActive = (raw: string | undefined) => {
      const trimmed = raw?.trim();
      if (!trimmed) return;
      const body = normalizeOpenSshPublicKey(trimmed, false) || trimmed;
      if (!activeByBody.has(body)) activeByBody.set(body, trimmed);
    };
    const addRevoked = (raw: string | undefined) => {
      const trimmed = raw?.trim();
      if (!trimmed) return;
      const body = normalizeOpenSshPublicKey(trimmed, false) || trimmed;
      if (!revokedByBody.has(body)) revokedByBody.set(body, trimmed);
    };
    for (const node of sshMeshStore.listNodes(true)) {
      const key = node.clientPublicKey?.trim();
      if (!key) continue;
      if (node.revoked) {
        addRevoked(key);
      } else {
        addActive(key);
      }
    }
    try {
      const localPubPath = path.join(os.homedir(), ".ssh", "nomsod_mesh_ed25519.pub");
      if (existsSync(localPubPath)) {
        const pub = readFileSync(localPubPath, "utf8").trim();
        if (pub) addActive(pub);
      }
    } catch {}
    for (const body of activeByBody.keys()) {
      revokedByBody.delete(body);
    }
    const activeKeys = [...activeByBody.values()];
    const revokedKeys = [...revokedByBody.values()];
    return {
      activeKeys,
      revokedKeys,
      keysHash: computeClusterKeysHash(activeKeys, revokedKeys)
    };
  }

  function getSshTargetSetupCommands(): SshTargetSetupCommands {
    return buildSshKeySetupCommands(getClusterSshKeys().activeKeys);
  }

  function resolveSshRelayCandidates(preferredViaNode?: string) {
    const onlineAgents = hub.listDevices().filter(d => d.online && !d.isSupportGuest);
    if (onlineAgents.length === 0) return [];
    const ordered: typeof onlineAgents = [];
    const seen = new Set<string>();
    const add = (d: (typeof onlineAgents)[number] | undefined) => {
      if (!d || seen.has(d.deviceId)) return;
      seen.add(d.deviceId);
      ordered.push(d);
    };
    const pref = preferredViaNode?.trim().toLowerCase();
    if (pref) {
      add(
        onlineAgents.find(
          d =>
            d.deviceId.toLowerCase() === pref ||
            d.displayName.toLowerCase() === pref ||
            d.hostname.toLowerCase() === pref
        )
      );
    }
    add(
      onlineAgents.find(
        d =>
          d.displayName.toLowerCase() === nodeName.toLowerCase() ||
          d.hostname.toLowerCase() === nodeName.toLowerCase()
      )
    );
    for (const d of onlineAgents) add(d);
    return ordered;
  }

  async function dispatchSshTargetRequest(
    targetDeviceId: string,
    method: string,
    params: unknown,
    timeoutMs?: number,
    overrideViaNode?: string
  ): Promise<unknown> {
    const target = sshTargetStore.getTarget(targetDeviceId);
    if (!target) {
      throw new Error(`Unknown SSH target: ${targetDeviceId}`);
    }
    const allCandidates = resolveSshRelayCandidates(overrideViaNode || target.viaNode);
    const candidates = overrideViaNode
      ? allCandidates.filter(d => {
          const pref = overrideViaNode.trim().toLowerCase();
          return (
            d.deviceId.toLowerCase() === pref ||
            d.displayName.toLowerCase() === pref ||
            d.hostname.toLowerCase() === pref
          );
        })
      : allCandidates;
    if (candidates.length === 0) {
      throw new Error(
        overrideViaNode
          ? `Requested relay node "${overrideViaNode}" is offline or unavailable for ${target.deviceId}.`
          : `No online Nomsod cluster agent available to relay SSH request to ${target.deviceId} (${target.host}).`
      );
    }
    const baseTimeout = timeoutMs ? Math.min(timeoutMs + 5_000, 310_000) : 90_000;
    const totalBudgetMs = Math.min(Math.max(baseTimeout, 30_000), 310_000);
    const deadlineMs = Date.now() + totalBudgetMs;
    let lastErr: unknown = null;
    let lastViaNodeLabel = candidates[0].displayName || candidates[0].hostname || nodeName;
    const attemptedViaNodes: string[] = [];
    const attemptErrors: string[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs < 3_000) {
        if (!lastErr) lastErr = new Error(`SSH relay timeout budget exhausted for ${target.deviceId}`);
        break;
      }
      const perAttemptRpcTimeout = Math.min(baseTimeout, remainingMs);
      const perAttemptInnerTimeout = timeoutMs
        ? Math.min(timeoutMs, Math.max(3_000, perAttemptRpcTimeout - 2_000))
        : undefined;
      const relay = candidates[i];
      const viaNodeLabel = relay.displayName || relay.hostname || nodeName;
      lastViaNodeLabel = viaNodeLabel;
      attemptedViaNodes.push(viaNodeLabel);
      try {
        const result = await hub.request(
          relay.deviceId,
          "ssh_target.exec_rpc",
          {
            target: {
              id: target.id,
              deviceId: target.deviceId,
              host: target.host,
              port: target.port,
              username: target.username,
              platform: target.platform,
              identityFile: target.identityFile
            },
            method,
            params: params && typeof params === "object" ? params : {},
            viaNodeLabel,
            timeoutMs: perAttemptInnerTimeout
          },
          perAttemptRpcTimeout
        );
        if (method === "ssh.probe" && result && typeof result === "object") {
          const probeRes = result as SshTargetProbeResult;
          if (!probeRes.ok) {
            attemptErrors.push(`${viaNodeLabel}: ${probeRes.error || "SSH probe failed"}`);
            if (i < candidates.length - 1 && isSshRelayFailoverError(probeRes.error || "", method)) {
              lastErr = new Error(probeRes.error || "SSH probe failed");
              continue;
            }
            const enrichedProbe: SshTargetProbeResult =
              attemptedViaNodes.length > 1
                ? {
                    ...probeRes,
                    viaNode: attemptedViaNodes.join(" -> "),
                    error: attemptErrors.join(" | ")
                  }
                : probeRes;
            await sshTargetStore.recordProbeResult(target.id, enrichedProbe);
            return enrichedProbe;
          }
          await sshTargetStore.recordProbeResult(target.id, probeRes);
          if (probeRes.ok) {
            const { keysHash } = getClusterSshKeys();
            if (target.syncedKeysHash !== keysHash) {
              void syncSshTargetKeys({ idOrDeviceId: target.id }).catch(err => {
                console.warn(
                  `[ssh-target] post-probe key sync error for ${target.deviceId}: ${err instanceof Error ? err.message : String(err)}`
                );
              });
            }
          }
        } else {
          void sshTargetStore.markActivity(target.id, true);
        }
        return result;
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        attemptErrors.push(`${viaNodeLabel}: ${msg}`);
        if (i < candidates.length - 1 && isSshRelayFailoverError(msg, method)) {
          console.log(
            `[ssh-target] relay ${viaNodeLabel} failed for ${target.deviceId} (${msg}); failing over to next cluster agent`
          );
          continue;
        }
        break;
      }
    }
    const msg =
      attemptErrors.length > 1
        ? attemptErrors.join(" | ")
        : lastErr instanceof Error
          ? lastErr.message
          : String(lastErr || "SSH request failed");
    if (method === "ssh.probe") {
      const failProbe: SshTargetProbeResult = {
        ok: false,
        id: target.id,
        deviceId: target.deviceId,
        viaNode: attemptedViaNodes.length > 1 ? attemptedViaNodes.join(" -> ") : lastViaNodeLabel,
        latencyMs: 0,
        error: msg
      };
      await sshTargetStore.recordProbeResult(target.id, failProbe);
      return failProbe;
    }
    if (isSshRelayFailoverError(msg, method)) {
      void sshTargetStore.markActivity(target.id, false, msg);
    }
    throw lastErr instanceof Error ? lastErr : new Error(msg);
  }

  async function syncSingleSshTargetKeys(
    target: ReturnType<ClusterSshTargetStore["listTargets"]>[number],
    activeKeys: string[],
    revokedKeys: string[],
    keysHash: string,
    force: boolean
  ): Promise<SshTargetKeySyncItemResult> {
    const existing = sshTargetSyncLocks.get(target.id);
    if (existing) return existing;

    const run = (async (): Promise<SshTargetKeySyncItemResult> => {
      const fresh = sshTargetStore.getTarget(target.id) || target;
      if (!force && fresh.syncedKeysHash === keysHash) {
        return {
          id: fresh.id,
          deviceId: fresh.deviceId,
          label: fresh.label,
          ok: true,
          skipped: true,
          totalClusterKeys: fresh.syncedKeyCount ?? activeKeys.length
        };
      }
      try {
        const res = (await dispatchSshTargetRequest(
          fresh.id,
          "ssh.sync_keys",
          { activeKeys, revokedKeys },
          30_000
        )) as {
          ok?: boolean;
          viaNode?: string;
          added?: number;
          removed?: number;
          totalClusterKeys?: number;
          filePath?: string;
          error?: string;
        };
        if (res && res.ok) {
          await sshTargetStore.recordKeySyncResult(fresh.id, {
            ok: true,
            keysHash,
            keyCount: typeof res.totalClusterKeys === "number" ? res.totalClusterKeys : activeKeys.length
          });
          return {
            id: fresh.id,
            deviceId: fresh.deviceId,
            label: fresh.label,
            ok: true,
            viaNode: res.viaNode,
            added: res.added,
            removed: res.removed,
            totalClusterKeys: res.totalClusterKeys ?? activeKeys.length,
            filePath: res.filePath
          };
        }
        const errMsg = res?.error || "ssh.sync_keys returned failure";
        await sshTargetStore.recordKeySyncResult(fresh.id, {
          ok: false,
          keysHash,
          keyCount: activeKeys.length,
          error: errMsg
        });
        return {
          id: fresh.id,
          deviceId: fresh.deviceId,
          label: fresh.label,
          ok: false,
          viaNode: res?.viaNode,
          error: errMsg
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        await sshTargetStore.recordKeySyncResult(fresh.id, {
          ok: false,
          keysHash,
          keyCount: activeKeys.length,
          error: errMsg
        });
        return {
          id: fresh.id,
          deviceId: fresh.deviceId,
          label: fresh.label,
          ok: false,
          error: errMsg
        };
      }
    })().finally(() => {
      if (sshTargetSyncLocks.get(target.id) === run) {
        sshTargetSyncLocks.delete(target.id);
      }
    });

    sshTargetSyncLocks.set(target.id, run);
    return run;
  }

  async function syncSshTargetKeys(opts?: {
    idOrDeviceId?: string;
    force?: boolean;
  }): Promise<SshTargetKeySyncSummary> {
    const { activeKeys, revokedKeys, keysHash } = getClusterSshKeys();
    const targets = opts?.idOrDeviceId
      ? (() => {
          const t = sshTargetStore.getTarget(opts.idOrDeviceId);
          if (!t) throw new Error(`Unknown SSH target: ${opts.idOrDeviceId}`);
          return [t];
        })()
      : sshTargetStore.listTargets();

    const results: SshTargetKeySyncItemResult[] = [];
    let synced = 0;
    let skipped = 0;
    let failed = 0;

    for (const target of targets) {
      const item = await syncSingleSshTargetKeys(target, activeKeys, revokedKeys, keysHash, Boolean(opts?.force));
      results.push(item);
      if (!item.ok) failed++;
      else if (item.skipped) skipped++;
      else synced++;
    }

    return {
      ok: failed === 0,
      keysHash,
      activeKeyCount: activeKeys.length,
      revokedKeyCount: revokedKeys.length,
      synced,
      skipped,
      failed,
      results
    };
  }

  function scheduleSshTargetKeySync(delayMs = 3_000): void {
    const effectiveDelay = delayMs + computeNodeStaggerMs(nodeName, 12_000);
    if (sshKeySyncInFlight) {
      sshKeySyncPending = true;
      return;
    }
    if (sshKeySyncDebounceTimer) clearTimeout(sshKeySyncDebounceTimer);
    sshKeySyncDebounceTimer = setTimeout(() => {
      sshKeySyncDebounceTimer = null;
      if (sshKeySyncInFlight) {
        sshKeySyncPending = true;
        return;
      }
      if (sshTargetStore.listTargets().length === 0) return;
      sshKeySyncInFlight = true;
      sshKeySyncPending = false;
      void syncSshTargetKeys()
        .then(summary => {
          if (summary.synced > 0 || summary.failed > 0) {
            console.log(
              `[ssh-target] auto key sync complete: synced=${summary.synced} skipped=${summary.skipped} failed=${summary.failed} (keys=${summary.activeKeyCount})`
            );
          }
        })
        .catch(err => {
          console.warn(`[ssh-target] auto key sync error: ${err instanceof Error ? err.message : String(err)}`);
        })
        .finally(() => {
          sshKeySyncInFlight = false;
          if (sshKeySyncPending) {
            sshKeySyncPending = false;
            scheduleSshTargetKeySync(2_000);
          }
        });
    }, effectiveDelay);
    sshKeySyncDebounceTimer.unref();
  }

  async function runPeriodicProbeSweep(minAgeMs = 4 * 60_000): Promise<void> {
    if (sshProbeInFlight) return;
    sshProbeInFlight = true;
    try {
      const targets = sshTargetStore.listTargets();
      if (targets.length === 0) return;
      const nowMs = Date.now();
      const localNorm = nodeName.trim().toLowerCase();
      for (const target of targets) {
        const lastCheck = target.lastCheckedAtMs ?? 0;
        if (nowMs - lastCheck < minAgeMs) continue;
        // Prefer running periodic probe from the target's configured viaNode when it is online;
        // otherwise allow any node to probe if no preferred viaNode is set or preferred node is offline.
        const prefNorm = target.viaNode?.trim().toLowerCase();
        if (prefNorm && prefNorm !== localNorm) {
          const onlineAgents = hub.listDevices().filter(d => d.online && !d.isSupportGuest);
          const preferredOnline = onlineAgents.some(
            d =>
              d.deviceId.toLowerCase() === prefNorm ||
              d.displayName.toLowerCase() === prefNorm ||
              d.hostname.toLowerCase() === prefNorm
          );
          if (preferredOnline) continue;
        }
        try {
          // Omit overrideViaNode so dispatchSshTargetRequest prefers target.viaNode
          // when online and fails over cleanly to other online relays if preferred is offline.
          await dispatchSshTargetRequest(target.id, "ssh.probe", {}, 12_000);
        } catch (err) {
          // Best-effort background liveness check — log bounded warning to aid relay-pool diagnostics
          const reason = err instanceof Error ? err.message : String(err);
          console.warn(`[ssh-probe] periodic probe failed for target=${target.id}: ${reason.slice(0, 200)}`);
        }
      }
    } finally {
      sshProbeInFlight = false;
    }
  }

  function startPeriodicProbes(intervalMs = 5 * 60_000): void {
    if (sshProbeTimer) return;
    const clampedInterval = Math.max(60_000, intervalMs);
    const minAgeMs = Math.max(30_000, Math.floor(clampedInterval * 0.8));
    sshProbeTimer = setInterval(() => {
      void runPeriodicProbeSweep(minAgeMs);
    }, clampedInterval);
    sshProbeTimer.unref();
  }

  function clearTimers(): void {
    if (sshKeySyncDebounceTimer) {
      clearTimeout(sshKeySyncDebounceTimer);
      sshKeySyncDebounceTimer = null;
    }
    if (sshProbeTimer) {
      clearInterval(sshProbeTimer);
      sshProbeTimer = null;
    }
  }

  return {
    getClusterSshKeys,
    getSshTargetSetupCommands,
    dispatchSshTargetRequest,
    syncSshTargetKeys,
    scheduleSshTargetKeySync,
    startPeriodicProbes,
    runPeriodicProbeSweep,
    clearTimers
  };
}

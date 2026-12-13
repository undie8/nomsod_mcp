import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type http from "node:http";
import path from "node:path";
import type { URL } from "node:url";
import {
  signPeerResponse,
  verifyPeerAuthHeaders,
  verifyPeerAuthRequest
} from "./cluster-sync-utils.js";
import { launchDetached } from "./mac-housekeeping.js";
import { parseJsonObjectBody, readJsonBody, readRawBody, sendJson } from "./supervisor-helpers.js";

export const DEFAULT_UPDATE_LEASE_TTL_MS = 180_000;
const MIN_UPDATE_LEASE_TTL_MS = 15_000;
const MAX_UPDATE_LEASE_TTL_MS = 600_000;
const TIE_BREAK_WINDOW_MS = 15_000;
const DEFAULT_NUDGE_COOLDOWN_MS = 15_000;
const PEER_REQUEST_TIMEOUT_MS = 3_000;
const RECENT_PEER_REQUEST_TIMEOUT_MS = 1_500;
const PEER_BODY_MAX_BYTES = 16 * 1024;
const CONTROL_BODY_MAX_BYTES = 16 * 1024;
const MAX_NODE_NAME_LEN = 128;
const MAX_VERSION_LEN = 64;
const MAX_REASON_LEN = 160;

function sanitizeTextField(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, maxLen);
}

export interface UpdateLeaseRecord {
  nodeName: string;
  targetVersion: string;
  acquiredAtMs: number;
  expiresAtMs: number;
  ttlMs: number;
  confirmed: boolean;
}

export type LocalLeaseAcquireResult =
  | { granted: true; lease: UpdateLeaseRecord; preemptedPrevious?: string }
  | { granted: false; reason: "held_by_peer"; holder: UpdateLeaseRecord };

export interface UpdateLeaseCoordinatorOptions {
  defaultTtlMs?: number;
  minTtlMs?: number;
  maxTtlMs?: number;
  now?: () => number;
}

function clampTtl(raw: unknown, fallback: number, min: number, max: number): number {
  const num = typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : fallback;
  return Math.max(min, Math.min(max, num));
}

function sameNode(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export class UpdateLeaseCoordinator {
  private lease: UpdateLeaseRecord | null = null;
  private readonly defaultTtlMs: number;
  private readonly minTtlMs: number;
  private readonly maxTtlMs: number;
  private readonly now: () => number;

  constructor(options: UpdateLeaseCoordinatorOptions = {}) {
    this.minTtlMs = options.minTtlMs ?? MIN_UPDATE_LEASE_TTL_MS;
    this.maxTtlMs = options.maxTtlMs ?? MAX_UPDATE_LEASE_TTL_MS;
    this.defaultTtlMs = clampTtl(
      options.defaultTtlMs,
      DEFAULT_UPDATE_LEASE_TTL_MS,
      this.minTtlMs,
      this.maxTtlMs
    );
    this.now = options.now ?? (() => Date.now());
  }

  current(): UpdateLeaseRecord | null {
    if (!this.lease) return null;
    if (this.now() >= this.lease.expiresAtMs) {
      this.lease = null;
      return null;
    }
    return { ...this.lease };
  }

  tryAcquire(params: {
    nodeName: string;
    targetVersion: string;
    ttlMs?: number;
    acquiredAtMs?: number;
    confirmed?: boolean;
  }): LocalLeaseAcquireResult {
    const cleanNode = sanitizeTextField(params.nodeName, MAX_NODE_NAME_LEN);
    const cleanVersion = sanitizeTextField(params.targetVersion, MAX_VERSION_LEN) || "unknown";
    const nowMs = this.now();
    const ttlMs = clampTtl(params.ttlMs, this.defaultTtlMs, this.minTtlMs, this.maxTtlMs);
    const acquiredAtMs =
      typeof params.acquiredAtMs === "number" && Number.isFinite(params.acquiredAtMs)
        ? Math.min(nowMs + 5_000, Math.max(nowMs - ttlMs, Math.floor(params.acquiredAtMs)))
        : nowMs;
    const confirmed = Boolean(params.confirmed);

    const active = this.current();
    if (!active) {
      this.lease = {
        nodeName: cleanNode,
        targetVersion: cleanVersion,
        acquiredAtMs,
        expiresAtMs: nowMs + ttlMs,
        ttlMs,
        confirmed
      };
      return { granted: true, lease: { ...this.lease } };
    }

    if (sameNode(active.nodeName, cleanNode)) {
      this.lease = {
        nodeName: cleanNode,
        targetVersion: cleanVersion,
        acquiredAtMs: active.acquiredAtMs,
        expiresAtMs: nowMs + ttlMs,
        ttlMs,
        confirmed: active.confirmed || confirmed
      };
      return { granted: true, lease: { ...this.lease } };
    }

    // Break simultaneous tentative lease races deterministically by lexicographical nodeName.
    const withinTieWindow = Math.abs(acquiredAtMs - active.acquiredAtMs) <= TIE_BREAK_WINDOW_MS;
    if (!active.confirmed && withinTieWindow && cleanNode.toLowerCase() < active.nodeName.toLowerCase()) {
      const preemptedPrevious = active.nodeName;
      this.lease = {
        nodeName: cleanNode,
        targetVersion: cleanVersion,
        acquiredAtMs,
        expiresAtMs: nowMs + ttlMs,
        ttlMs,
        confirmed
      };
      return { granted: true, lease: { ...this.lease }, preemptedPrevious };
    }

    return { granted: false, reason: "held_by_peer", holder: active };
  }

  confirm(nodeName: string): UpdateLeaseRecord | null {
    const active = this.current();
    if (!active || !sameNode(active.nodeName, nodeName)) return null;
    this.lease = { ...active, confirmed: true };
    return { ...this.lease };
  }

  release(nodeName: string): { released: boolean; holder: UpdateLeaseRecord | null } {
    const active = this.current();
    if (!active) return { released: false, holder: null };
    if (!sameNode(active.nodeName, nodeName)) {
      return { released: false, holder: active };
    }
    this.lease = null;
    return { released: true, holder: null };
  }
}

export type PeerJsonRequestFn = (
  baseUrl: string,
  method: "GET" | "POST",
  requestTarget: string,
  bodyObj?: unknown,
  timeoutMs?: number,
  maxResponseBytes?: number
) => Promise<{ status: number; json: Record<string, unknown> } | null>;

export interface ClusterUpdateServiceDeps {
  root: string;
  nodeName: string;
  clusterId: string;
  clusterKey: string;
  getPeerUrls: () => Promise<string[]> | string[];
  /** Optional snapshot of recently authenticated peer URLs so brief restarts do not collapse peer counts to 0. */
  getRecentPeerUrls?: () => string[];
  /** Retention window for peer URLs observed via getPeerUrls (defaults to DEFAULT_UPDATE_LEASE_TTL_MS). */
  knownPeerTtlMs?: number;
  peerJsonRequest: PeerJsonRequestFn;
  getReadyTunnelPeers: () => number;
  triggerLocalUpdater?: () => { triggered: boolean; reason: string };
  nudgeCooldownMs?: number;
  now?: () => number;
}

export function defaultTriggerLocalUpdater(root: string): { triggered: boolean; reason: string } {
  if (process.platform === "darwin") {
    const updaterRunner = path.resolve(root, "scripts", "macos", "Nomsod MCP Updater");
    if (!existsSync(updaterRunner)) {
      return { triggered: false, reason: "updater_script_missing" };
    }
    launchDetached(root, "/bin/sh", [updaterRunner, root]);
    return { triggered: true, reason: "launched_macos_updater" };
  }
  if (process.platform === "win32") {
    try {
      const child = spawn("schtasks.exe", ["/Run", "/TN", "NomsodMCP-Updater"], {
        cwd: root,
        detached: true,
        stdio: "ignore",
        windowsHide: true
      });
      child.on("error", () => {});
      child.unref();
      return { triggered: true, reason: "triggered_windows_task" };
    } catch (err) {
      return {
        triggered: false,
        reason: err instanceof Error ? err.message : "trigger_failed"
      };
    }
  }
  return { triggered: false, reason: "unsupported_platform" };
}

export function createClusterUpdateService(deps: ClusterUpdateServiceDeps) {
  const now = deps.now ?? (() => Date.now());
  const coordinator = new UpdateLeaseCoordinator({ now });
  const nudgeCooldownMs = deps.nudgeCooldownMs ?? DEFAULT_NUDGE_COOLDOWN_MS;
  const triggerLocal = deps.triggerLocalUpdater ?? (() => defaultTriggerLocalUpdater(deps.root));
  const knownPeerTtlMs =
    typeof deps.knownPeerTtlMs === "number" && Number.isFinite(deps.knownPeerTtlMs) && deps.knownPeerTtlMs >= 0
      ? deps.knownPeerTtlMs
      : DEFAULT_UPDATE_LEASE_TTL_MS;
  const knownPeers = new Map<string, number>();
  let lastNudgeAtMs = 0;
  let acquireQueue: Promise<void> = Promise.resolve();

  const resolveLeasePeers = async (): Promise<{
    reachable: string[];
    reachableSet: Set<string>;
    known: string[];
  }> => {
    const currentMs = now();
    const rawReachable = await deps.getPeerUrls();
    const reachableSet = new Set<string>();
    for (const entry of rawReachable) {
      const clean = typeof entry === "string" ? entry.trim() : "";
      if (clean) reachableSet.add(clean);
    }
    for (const [peer, seenAt] of knownPeers) {
      if (knownPeerTtlMs === 0 || currentMs - seenAt > knownPeerTtlMs) {
        knownPeers.delete(peer);
      }
    }
    if (knownPeerTtlMs > 0) {
      for (const peer of reachableSet) {
        knownPeers.set(peer, currentMs);
      }
    }
    const knownSet = new Set<string>(reachableSet);
    for (const peer of knownPeers.keys()) {
      knownSet.add(peer);
    }
    if (knownPeerTtlMs > 0 && deps.getRecentPeerUrls) {
      for (const entry of deps.getRecentPeerUrls()) {
        const clean = typeof entry === "string" ? entry.trim() : "";
        if (clean) knownSet.add(clean);
      }
    }
    return {
      reachable: [...reachableSet],
      reachableSet,
      known: [...knownSet]
    };
  };

  const triggerLocalWithCooldown = (): { triggered: boolean; reason: string; cooldownRemainingMs?: number } => {
    const currentMs = now();
    const elapsed = currentMs - lastNudgeAtMs;
    if (lastNudgeAtMs > 0 && elapsed < nudgeCooldownMs) {
      return {
        triggered: false,
        reason: "cooldown_active",
        cooldownRemainingMs: nudgeCooldownMs - elapsed
      };
    }
    const result = triggerLocal();
    if (result.triggered) {
      lastNudgeAtMs = currentMs;
    }
    return result;
  };

  const acquireAcrossClusterInner = async (rawTargetVersion: string, ttlMs?: number) => {
    const targetVersion = sanitizeTextField(rawTargetVersion, MAX_VERSION_LEN) || "unknown";
    const { known: peerUrls, reachableSet } = await resolveLeasePeers();
    const configuredPeers = peerUrls.length;
    const acquiredAtMs = now();
    const localAttempt = coordinator.tryAcquire({
      nodeName: deps.nodeName,
      targetVersion,
      ttlMs,
      acquiredAtMs,
      confirmed: false
    });
    if (!localAttempt.granted) {
      return {
        ok: true,
        granted: false,
        reason: localAttempt.reason,
        holder: localAttempt.holder,
        nodeName: deps.nodeName,
        readyTunnelPeers: deps.getReadyTunnelPeers(),
        configuredPeers,
        peersReached: 0,
        legacyPeers: 0,
        unreachablePeers: 0
      };
    }

    if (configuredPeers > 0 && !deps.clusterKey) {
      coordinator.release(deps.nodeName);
      return {
        ok: true,
        granted: false,
        reason: "cluster_key_unavailable",
        holder: { nodeName: "cluster_key_unavailable" },
        nodeName: deps.nodeName,
        readyTunnelPeers: deps.getReadyTunnelPeers(),
        configuredPeers,
        peersReached: 0,
        legacyPeers: 0,
        unreachablePeers: 0
      };
    }

    const grantedPeers: string[] = [];
    let peersReached = 0;
    let legacyPeers = 0;
    let unreachablePeers = 0;
    let unexpectedErrors = 0;
    let conflictHolder: unknown = null;

    const rollbackGranted = async () => {
      if (grantedPeers.length === 0) return;
      await Promise.all(
        grantedPeers.map(peer =>
          deps
            .peerJsonRequest(
              peer,
              "POST",
              "/internal/update-lease/release",
              { nodeName: deps.nodeName },
              PEER_REQUEST_TIMEOUT_MS,
              32 * 1024
            )
            .catch(() => null)
        )
      );
    };

    try {
      if (configuredPeers > 0 && deps.clusterKey) {
        const payload = {
          nodeName: deps.nodeName,
          targetVersion: localAttempt.lease.targetVersion,
          ttlMs: localAttempt.lease.ttlMs,
          acquiredAtMs: localAttempt.lease.acquiredAtMs
        };
        const settledResponses = await Promise.allSettled(
          peerUrls.map(async peer => {
            const isCurrentlyReachable = reachableSet.has(peer);
            const reqTimeoutMs = isCurrentlyReachable ? PEER_REQUEST_TIMEOUT_MS : RECENT_PEER_REQUEST_TIMEOUT_MS;
            const res = await deps.peerJsonRequest(
              peer,
              "POST",
              "/internal/update-lease/acquire",
              payload,
              reqTimeoutMs,
              64 * 1024
            );
            if (res !== null) {
              return { peer, res, isLegacy: false };
            }
            if (!isCurrentlyReachable) {
              return { peer, res: null, isLegacy: false };
            }
            // Older authenticated hubs return an unsigned 404 for unknown routes, which
            // peerJsonRequest discards as null. Probe a known signed route and retry acquire
            // once so a modern peer finishing a reboot is not misclassified as legacy.
            const legacyProbe = await deps.peerJsonRequest(
              peer,
              "GET",
              "/internal/sync/digest",
              undefined,
              PEER_REQUEST_TIMEOUT_MS,
              64 * 1024
            );
            if (legacyProbe && legacyProbe.status === 200) {
              const retryRes = await deps.peerJsonRequest(
                peer,
                "POST",
                "/internal/update-lease/acquire",
                payload,
                PEER_REQUEST_TIMEOUT_MS,
                64 * 1024
              );
              if (retryRes !== null) {
                return { peer, res: retryRes, isLegacy: false };
              }
              return { peer, res: null, isLegacy: true };
            }
            return { peer, res: null, isLegacy: false };
          })
        );

        let firstPhase1Error: unknown = null;
        let hasPhase1Error = false;
        const responses: Array<{ peer: string; res: { status: number; json: Record<string, unknown> } | null; isLegacy: boolean }> = [];
        for (const outcome of settledResponses) {
          if (outcome.status === "rejected") {
            if (!hasPhase1Error) {
              hasPhase1Error = true;
              firstPhase1Error = outcome.reason;
            }
          } else {
            responses.push(outcome.value);
          }
        }

        for (const { peer, res, isLegacy } of responses) {
          if (isLegacy || (res && res.status === 404)) {
            legacyPeers += 1;
            continue;
          }
          if (!res) {
            unreachablePeers += 1;
            continue;
          }
          if (res.status === 200 && res.json.granted === true) {
            peersReached += 1;
            grantedPeers.push(peer);
          } else if (res.json.granted === false) {
            peersReached += 1;
            conflictHolder = res.json.holder ?? { nodeName: String(res.json.nodeName || peer) };
          } else {
            unexpectedErrors += 1;
          }
        }
        if (hasPhase1Error) {
          throw firstPhase1Error;
        }
      }

      if (conflictHolder) {
        coordinator.release(deps.nodeName);
        await rollbackGranted();
        return {
          ok: true,
          granted: false,
          reason: "held_by_peer",
          holder: conflictHolder,
          nodeName: deps.nodeName,
          readyTunnelPeers: deps.getReadyTunnelPeers(),
          configuredPeers,
          peersReached,
          legacyPeers,
          unreachablePeers
        };
      }

      if (unexpectedErrors > 0 || unreachablePeers > 0) {
        coordinator.release(deps.nodeName);
        await rollbackGranted();
        return {
          ok: true,
          granted: false,
          reason: unexpectedErrors > 0 ? "peer_error" : "peer_unreachable",
          holder: { nodeName: unexpectedErrors > 0 ? "peer_error" : "unreachable_peer" },
          nodeName: deps.nodeName,
          readyTunnelPeers: deps.getReadyTunnelPeers(),
          configuredPeers,
          peersReached,
          legacyPeers,
          unreachablePeers
        };
      }

      const confirmed = coordinator.confirm(deps.nodeName);
      if (!confirmed) {
        await rollbackGranted();
        return {
          ok: true,
          granted: false,
          reason: "preempted_by_peer",
          holder: coordinator.current(),
          nodeName: deps.nodeName,
          readyTunnelPeers: deps.getReadyTunnelPeers(),
          configuredPeers,
          peersReached,
          legacyPeers,
          unreachablePeers
        };
      }

      // Verify phase-2 confirmation on every granted peer so preemption during the window
      // between phase 1 and phase 2 rolls back instead of causing a split-brain restart.
      if (grantedPeers.length > 0 && deps.clusterKey) {
        const settledConfirmResponses = await Promise.allSettled(
          grantedPeers.map(async peer => ({
            peer,
            res: await deps.peerJsonRequest(
              peer,
              "POST",
              "/internal/update-lease/acquire",
              {
                nodeName: deps.nodeName,
                targetVersion: confirmed.targetVersion,
                ttlMs: confirmed.ttlMs,
                acquiredAtMs: confirmed.acquiredAtMs,
                confirmed: true
              },
              PEER_REQUEST_TIMEOUT_MS,
              32 * 1024
            )
          }))
        );

        let firstPhase2Error: unknown = null;
        let hasPhase2Error = false;
        const confirmResponses: Array<{ peer: string; res: { status: number; json: Record<string, unknown> } | null }> = [];
        for (const outcome of settledConfirmResponses) {
          if (outcome.status === "rejected") {
            if (!hasPhase2Error) {
              hasPhase2Error = true;
              firstPhase2Error = outcome.reason;
            }
          } else {
            confirmResponses.push(outcome.value);
          }
        }
        if (hasPhase2Error) {
          throw firstPhase2Error;
        }

        let phase2ConflictHolder: unknown = null;
        let phase2Failed = false;
        for (const { peer, res } of confirmResponses) {
          if (!res) {
            phase2Failed = true;
          } else if (res.status === 409 || res.json.granted === false) {
            phase2ConflictHolder = res.json.holder ?? { nodeName: String(res.json.nodeName || peer) };
          } else if (res.status !== 200 || res.json.granted !== true) {
            phase2Failed = true;
          }
        }

        if (phase2ConflictHolder || phase2Failed) {
          coordinator.release(deps.nodeName);
          await rollbackGranted();
          return {
            ok: true,
            granted: false,
            reason: phase2ConflictHolder ? "preempted_by_peer" : "confirm_failed",
            holder: phase2ConflictHolder ?? { nodeName: "peer" },
            nodeName: deps.nodeName,
            readyTunnelPeers: deps.getReadyTunnelPeers(),
            configuredPeers,
            peersReached,
            legacyPeers,
            unreachablePeers
          };
        }
      }

      return {
        ok: true,
        granted: true,
        lease: confirmed,
        nodeName: deps.nodeName,
        readyTunnelPeers: deps.getReadyTunnelPeers(),
        configuredPeers,
        peersReached,
        legacyPeers,
        unreachablePeers
      };
    } catch (err) {
      coordinator.release(deps.nodeName);
      await rollbackGranted();
      throw err;
    }
  };

  const enqueueLeaseOp = <T>(fn: () => Promise<T>): Promise<T> => {
    const resultPromise = acquireQueue.then(fn);
    acquireQueue = resultPromise.then(
      () => undefined,
      () => undefined
    );
    return resultPromise;
  };

  const acquireAcrossCluster = (targetVersion: string, ttlMs?: number) =>
    enqueueLeaseOp(() => acquireAcrossClusterInner(targetVersion, ttlMs));

  const releaseAcrossClusterInner = async () => {
    const localResult = coordinator.release(deps.nodeName);
    const { known: peerUrls, reachableSet } = await resolveLeasePeers();
    const configuredPeers = peerUrls.length;
    let peersNotified = 0;
    let legacyPeers = 0;
    if (configuredPeers > 0 && deps.clusterKey) {
      const results = await Promise.all(
        peerUrls.map(async peer => {
          const isCurrentlyReachable = reachableSet.has(peer);
          const reqTimeoutMs = isCurrentlyReachable ? PEER_REQUEST_TIMEOUT_MS : RECENT_PEER_REQUEST_TIMEOUT_MS;
          const res = await deps.peerJsonRequest(
            peer,
            "POST",
            "/internal/update-lease/release",
            { nodeName: deps.nodeName },
            reqTimeoutMs,
            32 * 1024
          );
          if (res !== null) {
            if (res.status === 200) return "notified" as const;
            if (res.status === 404) return "legacy" as const;
            return "failed" as const;
          }
          if (!isCurrentlyReachable) {
            return "failed" as const;
          }
          const legacyProbe = await deps.peerJsonRequest(
            peer,
            "GET",
            "/internal/sync/digest",
            undefined,
            PEER_REQUEST_TIMEOUT_MS,
            64 * 1024
          );
          if (legacyProbe && legacyProbe.status === 200) {
            const retryRes = await deps.peerJsonRequest(
              peer,
              "POST",
              "/internal/update-lease/release",
              { nodeName: deps.nodeName },
              PEER_REQUEST_TIMEOUT_MS,
              32 * 1024
            );
            if (retryRes !== null) {
              if (retryRes.status === 200) return "notified" as const;
              if (retryRes.status === 404) return "legacy" as const;
              return "failed" as const;
            }
            return "legacy" as const;
          }
          return "failed" as const;
        })
      );
      peersNotified = results.filter(r => r === "notified").length;
      legacyPeers = results.filter(r => r === "legacy").length;
    }
    return {
      ok: true,
      nodeName: deps.nodeName,
      releasedLocal: localResult.released,
      configuredPeers,
      peersNotified,
      legacyPeers,
      activeLease: coordinator.current()
    };
  };

  const releaseAcrossCluster = () => enqueueLeaseOp(() => releaseAcrossClusterInner());

  const nudgePeers = async (reason?: string) => {
    const { known: peerUrls, reachableSet } = await resolveLeasePeers();
    const results = await Promise.all(
      peerUrls.map(async peer => {
        const reqTimeoutMs = reachableSet.has(peer) ? PEER_REQUEST_TIMEOUT_MS : RECENT_PEER_REQUEST_TIMEOUT_MS;
        const res = await deps.peerJsonRequest(
          peer,
          "POST",
          "/internal/update-lease/nudge",
          { fromNode: deps.nodeName, reason: reason || "release_published" },
          reqTimeoutMs,
          32 * 1024
        );
        if (!res) {
          return { peer, ok: false, reason: "unreachable" };
        }
        return {
          peer,
          ok: res.status === 200,
          status: res.status,
          triggered: Boolean(res.json.triggered),
          reason: typeof res.json.reason === "string" ? res.json.reason : undefined
        };
      })
    );
    return { ok: true, nodeName: deps.nodeName, results };
  };

  const servePeerHttp = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL
  ): Promise<boolean> => {
    if (url.pathname !== "/internal/update-lease" && !url.pathname.startsWith("/internal/update-lease/")) {
      return false;
    }
    if (!deps.clusterKey) {
      sendJson(res, 503, { error: "cluster_key_unavailable" });
      return true;
    }
    const requestTarget = url.pathname + url.search;
    const preAuth = verifyPeerAuthHeaders(req, requestTarget, deps.clusterId, deps.clusterKey);
    if (!preAuth.ok) {
      sendJson(res, 401, { error: "unauthorized" });
      return true;
    }
    let rawBody: Buffer | undefined;
    if (req.method === "POST") {
      try {
        rawBody = await readRawBody(req, PEER_BODY_MAX_BYTES);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        const status = /too large/i.test(msg) ? 413 : 400;
        sendJson(res, status, { ok: false, error: status === 413 ? "payload_too_large" : "invalid_body" });
        return true;
      }
    }
    const auth = verifyPeerAuthRequest(req, requestTarget, deps.clusterId, deps.clusterKey, rawBody);
    if (!auth.ok) {
      sendJson(res, 401, { error: "unauthorized" });
      return true;
    }
    const sendSigned = (status: number, value: unknown): void => {
      const bodyStr = JSON.stringify(value);
      const sig = signPeerResponse(deps.clusterId, deps.clusterKey, auth.reqNonce, status, bodyStr);
      res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-nomsod-peer-sig": sig
      });
      res.end(bodyStr);
    };
    const readSignedBody = (): Record<string, unknown> | null => {
      try {
        return parseJsonObjectBody(rawBody ?? Buffer.alloc(0));
      } catch {
        sendSigned(400, { ok: false, error: "invalid_json_body" });
        return null;
      }
    };

    if (req.method === "GET" && url.pathname === "/internal/update-lease") {
      sendSigned(200, {
        ok: true,
        nodeName: deps.nodeName,
        lease: coordinator.current(),
        readyTunnelPeers: deps.getReadyTunnelPeers()
      });
      return true;
    }

    if (req.method === "POST" && url.pathname === "/internal/update-lease/acquire") {
      const body = readSignedBody();
      if (!body) return true;
      const requester = sanitizeTextField(body.nodeName, MAX_NODE_NAME_LEN);
      if (!requester) {
        sendSigned(400, { ok: false, error: "missing_node_name" });
        return true;
      }
      const targetVersion = sanitizeTextField(body.targetVersion, MAX_VERSION_LEN) || "unknown";
      const result = coordinator.tryAcquire({
        nodeName: requester,
        targetVersion,
        ttlMs: typeof body.ttlMs === "number" ? body.ttlMs : undefined,
        acquiredAtMs: typeof body.acquiredAtMs === "number" ? body.acquiredAtMs : undefined,
        confirmed: body.confirmed === true
      });
      sendSigned(result.granted ? 200 : 409, { ok: true, nodeName: deps.nodeName, ...result });
      return true;
    }

    if (req.method === "POST" && url.pathname === "/internal/update-lease/release") {
      const body = readSignedBody();
      if (!body) return true;
      const requester = sanitizeTextField(body.nodeName, MAX_NODE_NAME_LEN);
      if (!requester) {
        sendSigned(400, { ok: false, error: "missing_node_name" });
        return true;
      }
      const result = coordinator.release(requester);
      sendSigned(200, { ok: true, nodeName: deps.nodeName, ...result });
      return true;
    }

    if (req.method === "POST" && url.pathname === "/internal/update-lease/nudge") {
      const body = readSignedBody();
      if (!body) return true;
      const fromNode = sanitizeTextField(body.fromNode, MAX_NODE_NAME_LEN) || "peer";
      const triggered = triggerLocalWithCooldown();
      console.log(
        `[supervisor] update nudge from ${fromNode}: triggered=${triggered.triggered} reason=${triggered.reason}`
      );
      sendSigned(200, { ok: true, nodeName: deps.nodeName, ...triggered });
      return true;
    }

    sendSigned(404, { error: "not_found" });
    return true;
  };

  const serveControlHttp = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL
  ): Promise<boolean> => {
    if (req.method === "GET" && url.pathname === "/cluster/update-lease") {
      const { known, reachable } = await resolveLeasePeers();
      sendJson(res, 200, {
        ok: true,
        nodeName: deps.nodeName,
        lease: coordinator.current(),
        readyTunnelPeers: deps.getReadyTunnelPeers(),
        configuredPeers: known.length,
        reachablePeers: reachable.length
      });
      return true;
    }
    if (req.method === "POST" && url.pathname === "/cluster/update-lease/acquire") {
      const body = await readJsonBody(req, CONTROL_BODY_MAX_BYTES);
      const targetVersion = sanitizeTextField(body.targetVersion, MAX_VERSION_LEN) || "unknown";
      const ttlMs = typeof body.ttlMs === "number" ? body.ttlMs : undefined;
      const result = await acquireAcrossCluster(targetVersion, ttlMs);
      sendJson(res, result.granted ? 200 : 409, result);
      return true;
    }
    if (req.method === "POST" && url.pathname === "/cluster/update-lease/release") {
      const result = await releaseAcrossCluster();
      sendJson(res, 200, result);
      return true;
    }
    if (req.method === "POST" && url.pathname === "/cluster/update-nudge-peers") {
      const body = await readJsonBody(req, CONTROL_BODY_MAX_BYTES);
      const reason = sanitizeTextField(body.reason, MAX_REASON_LEN) || undefined;
      const result = await nudgePeers(reason);
      sendJson(res, 200, result);
      return true;
    }
    return false;
  };

  return {
    coordinator,
    acquireAcrossCluster,
    releaseAcrossCluster,
    nudgePeers,
    triggerLocalWithCooldown,
    servePeerHttp,
    serveControlHttp
  };
}

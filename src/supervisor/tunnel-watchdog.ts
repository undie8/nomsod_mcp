/**
 * Decision rules for the local Cloudflare connector. Mirrors
 * scripts/windows/cloudflared-watchdog.ps1 so both platforms behave the same.
 *
 * Only local signals are trusted. The public hostname is load-balanced across every
 * node's connector, so a failed public probe says nothing about this node.
 */
export interface TunnelWatchdogState {
  failures: number;
  restartStreak: number;
  backoffUntil: number;
  drained: boolean;
  lastRunAt: number;
}

export interface TunnelWatchdogInputs {
  now: number;
  processRunning: boolean;
  /** cloudflared /ready reports >= 1 edge connection. */
  ready: boolean;
  /** Local supervisor /health answered ok. */
  originHealthy: boolean;
  /** Local supervisor says a ready peer hub covers more devices. */
  drainRecommended: boolean;
}

export type TunnelAction = "none" | "start" | "restart" | "drain" | "resume";

export interface TunnelDecision {
  action: TunnelAction;
  reason: string;
  state: TunnelWatchdogState;
}

export const TUNNEL_FAILURE_THRESHOLD = 3;
export const TUNNEL_RESUME_GRACE_MS = 3 * 60_000;
const MAX_BACKOFF_MS = 30 * 60_000;

export function initialTunnelWatchdogState(): TunnelWatchdogState {
  return { failures: 0, restartStreak: 0, backoffUntil: 0, drained: false, lastRunAt: 0 };
}

export function decideTunnelAction(previous: TunnelWatchdogState, inputs: TunnelWatchdogInputs): TunnelDecision {
  const state: TunnelWatchdogState = { ...previous, lastRunAt: inputs.now };
  const decide = (action: TunnelAction, reason: string): TunnelDecision => ({ action, reason, state });

  if (inputs.originHealthy && inputs.drainRecommended) {
    if (state.drained && !inputs.processRunning) return decide("none", "drained");
    state.drained = true;
    state.failures = 0;
    return decide("drain", "a ready peer hub sees more devices than this hub");
  }

  if (state.drained) {
    state.drained = false;
    state.failures = 0;
    return decide("resume", inputs.originHealthy ? "drain no longer recommended" : "origin unhealthy; not draining blind");
  }

  // After sleep or a missed schedule, give connections time to re-register.
  if (previous.lastRunAt && inputs.now - previous.lastRunAt > TUNNEL_RESUME_GRACE_MS) {
    state.failures = 0;
    return decide(inputs.processRunning ? "none" : "start", "resume grace after missed checks");
  }

  if (!inputs.processRunning) {
    state.failures = 0;
    return decide("start", "connector process missing");
  }

  if (inputs.ready) {
    state.failures = 0;
    state.restartStreak = 0;
    state.backoffUntil = 0;
    return decide("none", "ready");
  }

  state.failures += 1;
  if (state.failures < TUNNEL_FAILURE_THRESHOLD) {
    return decide("none", `connector not ready (${state.failures}/${TUNNEL_FAILURE_THRESHOLD})`);
  }
  if (inputs.now < state.backoffUntil) {
    return decide("none", "connector not ready; restart backoff active");
  }

  state.failures = 0;
  state.restartStreak += 1;
  state.backoffUntil = inputs.now + Math.min(MAX_BACKOFF_MS, 60_000 * 2 ** Math.min(state.restartStreak - 1, 5));
  return decide("restart", `connector not ready for ${TUNNEL_FAILURE_THRESHOLD} consecutive checks`);
}

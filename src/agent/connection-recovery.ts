export const AGENT_PROTOCOL_VERSION = 1;

/** Custom WebSocket application close codes handled by the Agent guardian. */
export const AGENT_CLOSE_CODES = {
  CLUSTER_SUSPENDED: 4003,
  CLUSTER_REVOKED: 4004,
  DEVICE_REVOKED: 4005,
  FALLBACK_PARKED: 4007,
  SESSION_REVOKED: 4008,
  AGENT_VERSION_UNSUPPORTED: 4009
} as const;

export type GatewayCloseDisposition =
  | { action: "halt"; code: number; reason: "cluster_revoked" | "device_revoked" | "agent_version_unsupported" }
  | { action: "reconnect"; code: number; tier: "transient" | "suspended"; delayMs: number };

/**
 * Bounded exponential full-jitter backoff returning an integer delay in `[baseMs, maxMs]`
 * where the upper envelope doubles from `baseMs` up to `maxMs`.
 */
export function fullJitterBackoffMs(
  attempt: number,
  baseMs = 1_000,
  maxMs = 60_000,
  rng: () => number = Math.random
): number {
  const safeBase = Math.max(0, Math.trunc(baseMs));
  const safeMax = Math.max(safeBase, Math.trunc(maxMs));
  const safeAttempt = Math.max(0, Math.min(Math.trunc(Number.isFinite(attempt) ? attempt : 0), 20));
  const ceiling = Math.min(safeMax, safeBase * 2 ** safeAttempt);
  const raw = rng();
  const unit = Math.min(0.999_999_999, Math.max(0, Number.isFinite(raw) ? raw : 0.5));
  return safeBase + Math.floor(unit * (ceiling - safeBase + 1));
}

/**
 * Maps a gateway WS close code (or `X-Nomsod-Close-Code` HTTP rejection header) to either a
 * permanent halt (surviving sleep/wake recovery) or a full-jitter reconnect delay.
 */
export function classifyGatewayCloseCode(
  code: number,
  attempt: number,
  rng: () => number = Math.random
): GatewayCloseDisposition {
  if (code === AGENT_CLOSE_CODES.CLUSTER_REVOKED) {
    return { action: "halt", code, reason: "cluster_revoked" };
  }
  if (code === AGENT_CLOSE_CODES.DEVICE_REVOKED) {
    return { action: "halt", code, reason: "device_revoked" };
  }
  if (code === AGENT_CLOSE_CODES.AGENT_VERSION_UNSUPPORTED) {
    return { action: "halt", code, reason: "agent_version_unsupported" };
  }
  if (code === AGENT_CLOSE_CODES.CLUSTER_SUSPENDED) {
    return {
      action: "reconnect",
      code,
      tier: "suspended",
      delayMs: fullJitterBackoffMs(attempt, 30_000, 300_000, rng)
    };
  }
  return {
    action: "reconnect",
    code,
    tier: "transient",
    delayMs: fullJitterBackoffMs(attempt, 1_000, 60_000, rng)
  };
}

function backoffMs(attempt: number): number {
  const base = Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5));
  return base + Math.floor(Math.random() * Math.max(250, base * 0.25));
}

/** Cadence for re-sampling a public route whose hub was already covered: 5s doubling to 3 min. */
export function fallbackProbeBackoffMs(attempt: number): number {
  const base = Math.min(180_000, 5_000 * 2 ** Math.min(attempt, 6));
  return base + Math.floor(Math.random() * base * 0.2);
}

export class ReconnectScheduler {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly attempts = new Map<string, number>();

  constructor(
    private readonly connect: (url: string) => void,
    private readonly delayForAttempt = backoffMs
  ) {}

  hasPending(url: string): boolean {
    return this.timers.has(url);
  }

  getAttempt(url: string): number {
    return this.attempts.get(url) ?? 0;
  }

  schedule(url: string, delayOverride?: number): number | undefined {
    if (this.timers.has(url)) return undefined;
    const attempt = this.attempts.get(url) || 0;
    const delay = delayOverride ?? this.delayForAttempt(attempt);
    this.attempts.set(url, attempt + 1);
    const timer = setTimeout(() => {
      this.timers.delete(url);
      this.connect(url);
    }, delay);
    timer.unref();
    this.timers.set(url, timer);
    return delay;
  }

  reset(url: string): void {
    const timer = this.timers.get(url);
    if (timer) clearTimeout(timer);
    this.timers.delete(url);
    this.attempts.delete(url);
  }

  clear(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.attempts.clear();
  }
}

export class ConnectionLiveness {
  private lastInbound: number;
  private lastCheck: number;
  private graceUntil = 0;

  constructor(private readonly staleMs: number, now = Date.now()) {
    this.lastInbound = now;
    this.lastCheck = now;
  }

  received(now = Date.now()): void {
    this.lastInbound = now;
  }

  resume(now = Date.now()): void {
    this.lastCheck = now;
    this.graceUntil = now + Math.min(this.staleMs, 30_000);
  }

  isStale(now = Date.now()): boolean {
    // Timer order after resume is unspecified; give inbound traffic time to recover.
    if (now - this.lastCheck > this.staleMs) this.resume(now);
    this.lastCheck = now;
    return now > this.graceUntil && now - this.lastInbound > this.staleMs;
  }
}

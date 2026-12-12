import type { RelayMessageLevel, RelaySendParams, RelaySendResult } from "../shared/relay-types.js";

export interface ClusterAlertRelaySink {
  sendMessage(params: RelaySendParams): Promise<RelaySendResult>;
}

export interface ClusterEventBusOptions {
  nodeName: string;
  defaultCooldownMs?: number;
  maxHistory?: number;
  now?: () => number;
  relaySink?: ClusterAlertRelaySink;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

export interface ClusterAlertInput {
  key: string;
  title: string;
  summary: string;
  level?: RelayMessageLevel;
  cooldownMs?: number;
  devices?: string[];
  dashboardUrl?: string;
}

export interface ClusterAlertRecord {
  key: string;
  title: string;
  summary: string;
  level: RelayMessageLevel;
  emittedAtMs: number;
  delivered: boolean;
  sentCount: number;
}

const DEFAULT_COOLDOWN_MS = 5 * 60 * 1_000;
const DEFAULT_MAX_HISTORY = 50;

export class ClusterEventBus {
  private readonly nodeName: string;
  private readonly defaultCooldownMs: number;
  private readonly maxHistory: number;
  private readonly now: () => number;
  private readonly relaySink?: ClusterAlertRelaySink;
  private readonly log: (level: "info" | "warn" | "error", message: string) => void;
  private readonly cooldownExpiresByKey = new Map<string, number>();
  private readonly history: ClusterAlertRecord[] = [];

  constructor(options: ClusterEventBusOptions) {
    this.nodeName = options.nodeName;
    this.defaultCooldownMs = Math.max(0, options.defaultCooldownMs ?? DEFAULT_COOLDOWN_MS);
    this.maxHistory = Math.max(1, options.maxHistory ?? DEFAULT_MAX_HISTORY);
    this.now = options.now ?? (() => Date.now());
    this.relaySink = options.relaySink;
    this.log =
      options.log ??
      ((level, msg) => {
        if (level === "error") console.error(`[cluster-events] ${msg}`);
        else if (level === "warn") console.warn(`[cluster-events] ${msg}`);
      });
  }

  /**
   * Emits a cluster lifecycle alert to enabled relays subscribed to `cluster.alert`,
   * enforcing a per-key cooldown to prevent notification storms.
   */
  async emitAlert(input: ClusterAlertInput): Promise<{ dispatched: boolean; throttled: boolean; sentCount: number }> {
    const key = input.key.trim();
    if (!key) return { dispatched: false, throttled: false, sentCount: 0 };

    const nowMs = this.now();
    const cooldownMs = Math.max(0, input.cooldownMs ?? this.defaultCooldownMs);
    if (this.cooldownExpiresByKey.size > 256) {
      for (const [k, exp] of this.cooldownExpiresByKey.entries()) {
        if (exp <= nowMs) this.cooldownExpiresByKey.delete(k);
      }
    }
    const expiresAtMs = this.cooldownExpiresByKey.get(key);
    if (expiresAtMs !== undefined && nowMs < expiresAtMs) {
      return { dispatched: false, throttled: true, sentCount: 0 };
    }

    if (cooldownMs > 0) {
      this.cooldownExpiresByKey.set(key, nowMs + cooldownMs);
    } else {
      this.cooldownExpiresByKey.delete(key);
    }
    const level: RelayMessageLevel = input.level ?? "warn";
    let sentCount = 0;
    let delivered = false;

    if (this.relaySink) {
      try {
        const res = await this.relaySink.sendMessage({
          event: "cluster.alert",
          title: input.title,
          summary: `${input.summary} (node: ${this.nodeName})`,
          level,
          devices: input.devices,
          dashboardUrl: input.dashboardUrl
        });
        sentCount = res.sentCount;
        delivered = res.ok && res.sentCount > 0;
      } catch (err) {
        this.log(
          "warn",
          `Cluster alert "${key}" relay delivery failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    this.history.unshift({
      key,
      title: input.title,
      summary: input.summary,
      level,
      emittedAtMs: nowMs,
      delivered,
      sentCount
    });
    if (this.history.length > this.maxHistory) {
      this.history.length = this.maxHistory;
    }

    return { dispatched: true, throttled: false, sentCount };
  }

  recentAlerts(limit = 20): ClusterAlertRecord[] {
    const max = Math.max(1, Math.min(this.maxHistory, Math.trunc(limit)));
    return this.history.slice(0, max).map(item => ({ ...item }));
  }

  clearCooldown(key: string): void {
    this.cooldownExpiresByKey.delete(key.trim());
  }
}

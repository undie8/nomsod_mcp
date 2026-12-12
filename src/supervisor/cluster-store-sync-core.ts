export interface CoalescedSyncControllerOptions<T> {
  /** Single-pass sync executor. */
  runOnce: () => Promise<T>;
  /** Fallback result returned if runNow() is called while stopped or disabled. */
  emptyResult: () => T;
  /** Periodic sync interval in milliseconds. */
  intervalMs: number;
  /** Optional delay before the first sync after start() (defaults to 0 = immediate). */
  initialDelayMs?: number;
  /** Optional guard evaluated before running a sync pass. */
  canRun?: () => boolean;
  /** Optional error hook for background timer-triggered sync failures. */
  onBackgroundError?: (err: unknown) => void;
}

export interface CoalescedSyncController<T> {
  isStopped(): boolean;
  isRunning(): boolean;
  start(): void;
  schedule(delayMs?: number): void;
  runNow(): Promise<T>;
  stop(): Promise<void>;
}

/**
 * Shared coalescing sync lifecycle controller for cluster stores.
 * Guarantees at most one in-flight sync pass at a time, coalesces concurrent
 * triggers into a single follow-up pass, and drains cleanly on stop().
 */
export function createCoalescedSyncController<T>(
  options: CoalescedSyncControllerOptions<T>
): CoalescedSyncController<T> {
  let stopped = false;
  let syncPending = false;
  let syncInFlight: Promise<T> | undefined;
  let initialTimer: NodeJS.Timeout | undefined;
  let scheduledTimer: NodeJS.Timeout | undefined;
  let intervalTimer: NodeJS.Timeout | undefined;

  const clearTimers = (): void => {
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = undefined;
    }
    if (scheduledTimer) {
      clearTimeout(scheduledTimer);
      scheduledTimer = undefined;
    }
    if (intervalTimer) {
      clearInterval(intervalTimer);
      intervalTimer = undefined;
    }
  };

  const triggerBackground = (): void => {
    if (stopped) return;
    void runNow().catch(err => {
      options.onBackgroundError?.(err);
    });
  };

  const runNow = async (): Promise<T> => {
    if (stopped || (options.canRun && !options.canRun())) {
      return options.emptyResult();
    }
    if (syncInFlight) {
      syncPending = true;
      return syncInFlight;
    }
    const run = (async () => {
      let last = options.emptyResult();
      do {
        syncPending = false;
        if (stopped || (options.canRun && !options.canRun())) {
          break;
        }
        last = await options.runOnce();
      } while (syncPending && !stopped);
      return last;
    })().finally(() => {
      if (syncInFlight === run) {
        syncInFlight = undefined;
      }
    });
    syncInFlight = run;
    return run;
  };

  return {
    isStopped(): boolean {
      return stopped;
    },

    isRunning(): boolean {
      return Boolean(syncInFlight);
    },

    start(): void {
      stopped = false;
      clearTimers();
      const initialDelayMs = Math.max(0, options.initialDelayMs ?? 0);
      if (initialDelayMs > 0) {
        initialTimer = setTimeout(() => {
          initialTimer = undefined;
          triggerBackground();
        }, initialDelayMs);
        initialTimer.unref?.();
      } else {
        triggerBackground();
      }
      intervalTimer = setInterval(() => {
        triggerBackground();
      }, Math.max(1_000, options.intervalMs));
      intervalTimer.unref?.();
    },

    schedule(delayMs = 0): void {
      if (stopped) return;
      if (delayMs <= 0) {
        triggerBackground();
        return;
      }
      if (scheduledTimer) return;
      scheduledTimer = setTimeout(() => {
        scheduledTimer = undefined;
        triggerBackground();
      }, delayMs);
      scheduledTimer.unref?.();
    },

    runNow,

    async stop(): Promise<void> {
      stopped = true;
      syncPending = false;
      clearTimers();
      if (syncInFlight) {
        await syncInFlight.catch(() => undefined);
      }
    }
  };
}

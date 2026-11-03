import type http from "node:http";
import type { Socket } from "node:net";
import os from "node:os";

export type PeerListenerState = "disabled" | "waiting_for_tailscale" | "listening" | "retrying";

export interface PeerListenerStatus {
  state: PeerListenerState;
  port: number;
  boundHost: string;
  since: string;
  attempts: number;
  lastErrorCode: string;
  lastError: string;
}

export interface PeerListenerOptions {
  port: number;
  /** Returns the desired bind address, or "" while it is not available yet. */
  resolveHost: () => string;
  /** Creates a fresh server with request/upgrade handlers attached. */
  createServer: () => http.Server;
  /** Re-detect interval while waiting or listening. */
  intervalMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  /** Accept only connections whose remote address passes this predicate. */
  allowRemote?: (remoteAddress: string) => boolean;
  log?: (level: "info" | "warn", message: string) => void;
}

export function isTailscaleIpv4(address: string): boolean {
  const parts = address.split(".").map(Number);
  return (
    parts.length === 4 &&
    parts.every(part => Number.isInteger(part) && part >= 0 && part <= 255) &&
    parts[0] === 100 &&
    parts[1] >= 64 &&
    parts[1] <= 127
  );
}

export function detectTailscaleIpv4(): string {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === "IPv4" && !entry.internal && isTailscaleIpv4(entry.address)) {
        return entry.address;
      }
    }
  }
  return "";
}

/** Tailscale CGNAT peers and loopback only; everything else is dropped before HTTP parsing. */
export function isAllowedPeerRemote(remoteAddress: string): boolean {
  const address = remoteAddress.replace(/^::ffff:/i, "");
  return address === "127.0.0.1" || address === "::1" || isTailscaleIpv4(address);
}

/**
 * Keeps the Tailscale peer endpoint bound for the whole Supervisor lifetime.
 * Tailscale can come up after the Supervisor (boot, wake, re-auth), and a bind
 * error must never take the public gateway down with it.
 */
export class PeerListener {
  private server: http.Server | undefined;
  private boundHost = "";
  private state: PeerListenerState = "waiting_for_tailscale";
  private since = new Date().toISOString();
  private attempts = 0;
  private lastErrorCode = "";
  private lastError = "";
  private backoffUntil = 0;
  private timer: NodeJS.Timeout | undefined;
  private reconciling: Promise<void> | undefined;
  private stopped = true;

  private readonly intervalMs: number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly allowRemote: (remoteAddress: string) => boolean;
  private readonly log: (level: "info" | "warn", message: string) => void;

  constructor(private readonly options: PeerListenerOptions) {
    this.intervalMs = options.intervalMs ?? 15_000;
    this.initialBackoffMs = options.initialBackoffMs ?? 1_000;
    this.maxBackoffMs = options.maxBackoffMs ?? 60_000;
    this.allowRemote = options.allowRemote ?? isAllowedPeerRemote;
    this.log = options.log ?? ((level, message) => {
      if (level === "warn") console.warn(message);
      else console.log(message);
    });
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.reconcile().finally(() => this.schedule());
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.reconciling?.catch(() => undefined);
    await this.closeServer();
    this.setState("disabled");
  }

  status(): PeerListenerStatus {
    return {
      state: this.state,
      port: this.options.port,
      boundHost: this.boundHost,
      since: this.since,
      attempts: this.attempts,
      lastErrorCode: this.lastErrorCode,
      lastError: this.lastError
    };
  }

  /** Status safe for unauthenticated endpoints: no addresses. */
  publicStatus(): Pick<PeerListenerStatus, "state" | "port" | "since" | "lastErrorCode"> {
    return {
      state: this.state,
      port: this.options.port,
      since: this.since,
      lastErrorCode: this.lastErrorCode
    };
  }

  reconcile(): Promise<void> {
    if (!this.reconciling) {
      this.reconciling = this.reconcileOnce().finally(() => {
        this.reconciling = undefined;
      });
    }
    return this.reconciling;
  }

  private schedule(): void {
    if (this.stopped) return;
    const delay = this.state === "retrying"
      ? Math.max(250, this.backoffUntil - Date.now())
      : this.intervalMs;
    this.timer = setTimeout(() => {
      void this.reconcile().finally(() => this.schedule());
    }, delay);
    this.timer.unref();
  }

  private async reconcileOnce(): Promise<void> {
    if (this.stopped) return;

    const desired = this.options.resolveHost().trim();
    if (!desired) {
      // Keep an existing socket: a host-bound listener resumes when the address returns.
      if (!this.server) this.setState("waiting_for_tailscale");
      return;
    }

    if (this.server && this.boundHost === desired && this.state === "listening") return;
    if (this.state === "retrying" && Date.now() < this.backoffUntil) return;

    await this.closeServer();
    if (this.stopped) return;

    const server = this.options.createServer();
    server.on("connection", (socket: Socket) => {
      if (!this.allowRemote(socket.remoteAddress || "")) socket.destroy();
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => reject(error);
        server.once("error", onError);
        server.listen(this.options.port, desired, () => {
          server.off("error", onError);
          resolve();
        });
      });
    } catch (error) {
      try { server.close(); } catch {}
      this.recordFailure(error);
      this.log("warn", `[supervisor] peer listener bind failed on ${desired}:${this.options.port}: ${this.lastErrorCode || this.lastError}; retry in ${Math.max(0, this.backoffUntil - Date.now())}ms`);
      return;
    }

    server.on("error", error => {
      if (this.server !== server) return;
      this.recordFailure(error);
      this.log("warn", `[supervisor] peer listener error: ${this.lastErrorCode || this.lastError}; rebinding`);
      void this.closeServer();
    });

    if (this.stopped) {
      await new Promise<void>(resolve => server.close(() => resolve()));
      return;
    }

    this.server = server;
    this.boundHost = desired;
    this.attempts = 0;
    this.backoffUntil = 0;
    this.lastErrorCode = "";
    this.lastError = "";
    this.setState("listening");
    this.log("info", `[supervisor] peer agent endpoint: ws://${desired}:${this.options.port}/agent`);
  }

  private recordFailure(error: unknown): void {
    this.attempts += 1;
    this.lastErrorCode = String((error as NodeJS.ErrnoException)?.code || "");
    this.lastError = error instanceof Error ? error.message : String(error);
    const base = Math.min(this.maxBackoffMs, this.initialBackoffMs * 2 ** (this.attempts - 1));
    const jitter = Math.floor(base * 0.2 * Math.random());
    this.backoffUntil = Date.now() + base + jitter;
    this.setState("retrying");
  }

  private async closeServer(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.boundHost = "";
    if (!server) return;
    // Upgraded agent sockets keep close() pending; the port is released immediately,
    // so do not let them block a rebind.
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 2_000);
      timer.unref();
      try {
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
        server.closeIdleConnections?.();
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }

  private setState(state: PeerListenerState): void {
    if (this.state === state) return;
    this.state = state;
    this.since = new Date().toISOString();
  }
}

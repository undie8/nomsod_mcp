import type { BrowserScreencastFrame, BrowserScreencastParams } from "../shared/browser-types.js";
import { asCdpRecord, type CdpEventListener, type CdpSendFn } from "./browser-cdp-types.js";

const DEFAULT_RING_BUFFER_SIZE = 8;
const MAX_RING_BUFFER_SIZE = 32;

export interface ScreencastStatus {
  active: boolean;
  format: "jpeg" | "png";
  quality: number;
  bufferSize: number;
  bufferedFrames: number;
  totalFramesReceived: number;
  droppedFrames: number;
  latestSequence: number;
}

/**
 * Latest-wins CDP `Page.startScreencast` ring buffer with automatic
 * `Page.screencastFrameAck` backpressure pacing.
 */
export class BrowserScreencastBuffer {
  private active = false;
  private format: "jpeg" | "png" = "jpeg";
  private quality = 70;
  private bufferSize = DEFAULT_RING_BUFFER_SIZE;
  private frames: BrowserScreencastFrame[] = [];
  private totalFramesReceived = 0;
  private droppedFrames = 0;
  private sequence = 0;
  private unsub: (() => void) | null = null;
  private ackInFlight = false;
  private pendingAckSessionId: number | null = null;

  public reset(): void {
    this.active = false;
    this.frames = [];
    this.totalFramesReceived = 0;
    this.droppedFrames = 0;
    this.sequence = 0;
    this.ackInFlight = false;
    this.pendingAckSessionId = null;
    if (this.unsub) {
      this.unsub();
      this.unsub = null;
    }
  }

  public getStatus(): ScreencastStatus {
    return {
      active: this.active,
      format: this.format,
      quality: this.quality,
      bufferSize: this.bufferSize,
      bufferedFrames: this.frames.length,
      totalFramesReceived: this.totalFramesReceived,
      droppedFrames: this.droppedFrames,
      latestSequence: this.sequence
    };
  }

  public getLatestFrame(): BrowserScreencastFrame | null {
    if (this.frames.length === 0) return null;
    return this.frames[this.frames.length - 1];
  }

  public getBufferedFrames(): BrowserScreencastFrame[] {
    return [...this.frames];
  }

  private pushFrame(frame: BrowserScreencastFrame): void {
    this.totalFramesReceived += 1;
    if (this.frames.length >= this.bufferSize) {
      this.frames.shift();
      this.droppedFrames += 1;
    }
    this.frames.push(frame);
  }

  private async drainAck(send: CdpSendFn): Promise<void> {
    if (this.ackInFlight) return;
    this.ackInFlight = true;
    try {
      while (this.pendingAckSessionId !== null && this.active) {
        const sid = this.pendingAckSessionId;
        this.pendingAckSessionId = null;
        await send("Page.screencastFrameAck", { sessionId: sid }, 5000).catch(() => {});
      }
    } finally {
      this.ackInFlight = false;
    }
  }

  public async startScreencast(
    params: Omit<BrowserScreencastParams, "action">,
    ctx: {
      send: CdpSendFn;
      on: (method: string, cb: CdpEventListener) => () => void;
    }
  ): Promise<ScreencastStatus> {
    const format: "jpeg" | "png" = params.format === "png" ? "png" : "jpeg";
    const quality = typeof params.quality === "number" && Number.isFinite(params.quality)
      ? Math.min(Math.max(Math.trunc(params.quality), 1), 100)
      : 70;
    const bufferSize = typeof params.bufferSize === "number" && Number.isFinite(params.bufferSize)
      ? Math.min(Math.max(Math.trunc(params.bufferSize), 1), MAX_RING_BUFFER_SIZE)
      : DEFAULT_RING_BUFFER_SIZE;
    const everyNthFrame = typeof params.everyNthFrame === "number" && Number.isFinite(params.everyNthFrame)
      ? Math.min(Math.max(Math.trunc(params.everyNthFrame), 1), 60)
      : 1;

    if (this.active) {
      await this.stopScreencast(ctx.send);
    }

    this.format = format;
    this.quality = quality;
    this.bufferSize = bufferSize;
    this.frames = [];
    this.totalFramesReceived = 0;
    this.droppedFrames = 0;
    this.sequence = 0;
    this.active = true;

    this.unsub = ctx.on("Page.screencastFrame", (rawParams) => {
      if (!this.active) return;
      const data = typeof rawParams.data === "string" ? rawParams.data : "";
      const sessionId = typeof rawParams.sessionId === "number" ? rawParams.sessionId : 0;
      const meta = asCdpRecord(rawParams.metadata);
      if (data) {
        this.sequence += 1;
        this.pushFrame({
          data,
          mimeType: this.format === "png" ? "image/png" : "image/jpeg",
          bytes: Math.round((data.length * 3) / 4),
          sessionId,
          timestamp: typeof meta.timestamp === "number" ? Math.round(meta.timestamp * 1000) : Date.now(),
          ...(typeof meta.deviceWidth === "number" ? { deviceWidth: meta.deviceWidth } : {}),
          ...(typeof meta.deviceHeight === "number" ? { deviceHeight: meta.deviceHeight } : {}),
          sequence: this.sequence
        });
      }
      if (sessionId > 0) {
        this.pendingAckSessionId = sessionId;
        void this.drainAck(ctx.send);
      }
    });

    const cdpParams: Record<string, unknown> = {
      format,
      everyNthFrame
    };
    if (format === "jpeg") {
      cdpParams.quality = quality;
    }
    if (typeof params.maxWidth === "number" && Number.isFinite(params.maxWidth) && params.maxWidth > 0) {
      cdpParams.maxWidth = Math.min(Math.max(Math.trunc(params.maxWidth), 64), 3840);
    }
    if (typeof params.maxHeight === "number" && Number.isFinite(params.maxHeight) && params.maxHeight > 0) {
      cdpParams.maxHeight = Math.min(Math.max(Math.trunc(params.maxHeight), 64), 2160);
    }

    try {
      await ctx.send("Page.startScreencast", cdpParams, 10000);
    } catch (err) {
      this.reset();
      throw err;
    }

    return this.getStatus();
  }

  public async stopScreencast(send: CdpSendFn): Promise<ScreencastStatus> {
    const wasActive = this.active;
    this.active = false;
    if (this.unsub) {
      this.unsub();
      this.unsub = null;
    }
    this.pendingAckSessionId = null;
    if (wasActive) {
      await send("Page.stopScreencast", {}, 5000).catch(() => {});
    }
    return this.getStatus();
  }

  public async execute(
    params: BrowserScreencastParams,
    ctx: {
      send: CdpSendFn;
      on: (method: string, cb: CdpEventListener) => () => void;
    }
  ): Promise<Record<string, unknown>> {
    if (params.action === "start") {
      return { ok: true, action: "start", ...(await this.startScreencast(params, ctx)) };
    }
    if (params.action === "stop") {
      return { ok: true, action: "stop", ...(await this.stopScreencast(ctx.send)) };
    }
    if (params.action === "latest") {
      const frame = this.getLatestFrame();
      return { ok: frame !== null, action: "latest", frame, status: this.getStatus() };
    }
    return { ok: true, action: "status", ...this.getStatus() };
  }
}

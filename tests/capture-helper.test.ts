import { describe, expect, it, vi } from "vitest";
import { executeDesktopAction, type DesktopActionDeps } from "../src/agent/actions-desktop.js";
import {
  cropScreenAction,
  getCaptureStreamStatus,
  probeCaptureHelper,
  resolveCaptureHelperBinary,
  shutdownCaptureHelper,
  triggerCaptureBurstBestEffort,
  tryFastPrimaryJpegScreenshot,
  waitForScreenChangeAction
} from "../src/agent/capture-helper.js";

describe("capture-helper", () => {
  it("respects explicit disable env var NOMSOD_CAPTURE_BIN=0", async () => {
    const prev = process.env.NOMSOD_CAPTURE_BIN;
    process.env.NOMSOD_CAPTURE_BIN = "0";
    try {
      expect(resolveCaptureHelperBinary()).toBeNull();
      const probe = await probeCaptureHelper();
      expect(probe.available).toBe(false);
      expect(probe.capabilities).toEqual([]);
      expect(await tryFastPrimaryJpegScreenshot({ maxEdge: 1600, quality: 78 })).toBeNull();
    } finally {
      if (prev === undefined) {
        delete process.env.NOMSOD_CAPTURE_BIN;
      } else {
        process.env.NOMSOD_CAPTURE_BIN = prev;
      }
      await shutdownCaptureHelper();
    }
  });

  it("dispatches desktop.wait_for_screen_change and desktop.crop_screen actions with validation", async () => {
    const waitForScreenChange = vi.fn().mockResolvedValue({
      changed: true,
      seq: 3,
      width: 1280,
      height: 720,
      jpegBytes: 4200,
      mimeType: "image/jpeg",
      imageBase64: "abc123"
    });
    const cropScreen = vi.fn().mockResolvedValue({
      seq: 3,
      width: 320,
      height: 240,
      jpegBytes: 1200,
      mimeType: "image/jpeg",
      imageBase64: "crop123"
    });
    const deps = {
      waitForScreenChange,
      cropScreen
    } as unknown as DesktopActionDeps;

    const waitRes = await executeDesktopAction(
      "desktop.wait_for_screen_change",
      { sinceSeq: 2, timeoutMs: 1500, includeImage: true, maxHeight: 720, jpegQuality: 80 },
      deps
    );
    expect(waitForScreenChange).toHaveBeenCalledWith({
      sinceSeq: 2,
      timeoutMs: 1500,
      minChangeRatio: undefined,
      includeImage: true,
      displayIndex: undefined,
      maxHeight: 720,
      jpegQuality: 80
    });
    expect(waitRes).toMatchObject({ changed: true, seq: 3 });

    const cropRes = await executeDesktopAction(
      "desktop.crop_screen",
      { x: 100, y: 120, w: 300, h: 250, jpegQuality: 85 },
      deps
    );
    expect(cropScreen).toHaveBeenCalledWith({
      x: 100,
      y: 120,
      w: 300,
      h: 250,
      jpegQuality: 85,
      displayIndex: undefined
    });
    expect(cropRes).toMatchObject({ seq: 3, width: 320, height: 240 });

    await expect(
      executeDesktopAction("desktop.crop_screen", { x: 100, y: 100, w: 0, h: 100 }, deps)
    ).rejects.toThrow(/w and h must be >= 1/);
  });

  it("captures from persistent ring buffer, waits for change, crops, and activates burst mode on Windows and macOS", async () => {
    const binary = resolveCaptureHelperBinary();
    if (!binary || (process.platform !== "win32" && process.platform !== "darwin")) {
      return;
    }
    try {
      const probe = await probeCaptureHelper();
      expect(probe.available).toBe(true);
      expect(probe.binaryPath).toBe(binary);
      expect(probe.capabilities).toContain("persistent_stream");
      expect(probe.capabilities).toContain("wait_for_change");
      expect(probe.capabilities).toContain("crop_latest");

      const first = await tryFastPrimaryJpegScreenshot({ maxEdge: 1600, quality: 78 });
      expect(first).not.toBeNull();
      expect(first!.mimeType).toBe("image/jpeg");
      expect(first!.width).toBeLessThanOrEqual(1600);
      expect(first!.bytes).toBeGreaterThan(1000);

      // Second read hits the in-memory ring buffer directly.
      const t0 = Date.now();
      const second = await tryFastPrimaryJpegScreenshot({ maxEdge: 1600, quality: 78 });
      const elapsedMs = Date.now() - t0;
      expect(second).not.toBeNull();
      expect(elapsedMs).toBeLessThan(250);

      // waitForScreenChangeAction(sinceSeq: 0) returns the latest frame immediately.
      const waited = await waitForScreenChangeAction({ sinceSeq: 0, timeoutMs: 2_000, includeImage: true });
      expect(waited.changed).toBe(true);
      expect(waited.seq).toBeGreaterThanOrEqual(1);
      expect(typeof waited.imageBase64).toBe("string");

      // cropScreenAction crops directly from the latest raw frame without re-capturing.
      const cropped = await cropScreenAction({ x: 100, y: 100, w: 300, h: 250, jpegQuality: 80 });
      expect(cropped.seq).toBeGreaterThanOrEqual(1);
      expect(cropped.width).toBeGreaterThan(0);
      expect(cropped.height).toBeGreaterThan(0);
      expect(cropped.jpegBytes).toBeGreaterThan(500);

      triggerCaptureBurstBestEffort(2_000);
      await new Promise((r) => setTimeout(r, 30));
      const status = await getCaptureStreamStatus();
      expect(status.running).toBe(true);
      expect(status.inBurst).toBe(true);
    } finally {
      await shutdownCaptureHelper();
    }
  });
});

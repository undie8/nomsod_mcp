import { describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  annotateImageWithBoxes,
  captureScreenshot,
  extractAnnotatableBoxes,
  mapImageToDesktopCoords,
  readImageFile,
  setLastScreenshotGeometry
} from "../src/agent/visual-helper.js";

describe("visual-helper", () => {
  it("should read svg and detect dimensions and mimeType", async () => {
    const tempSvg = path.join(os.tmpdir(), `test-image-${Date.now()}.svg`);
    const svgContent = `<svg width="200" height="100" xmlns="http://www.w3.org/2000/svg"><rect width="200" height="100" fill="red"/></svg>`;
    await fs.writeFile(tempSvg, svgContent, "utf8");

    try {
      const res = await readImageFile(tempSvg);
      expect(res.mimeType).toBe("image/svg+xml");
      expect(res.width).toBe(200);
      expect(res.height).toBe(100);
      expect(res.base64).toBeTruthy();
      expect(res.bytes).toBeGreaterThan(0);
    } finally {
      await fs.unlink(tempSvg);
    }
  });

  it("should read 1x1 png and detect dimensions", async () => {
    // 1x1 transparent PNG buffer
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const tempPng = path.join(os.tmpdir(), `test-image-${Date.now()}.png`);
    await fs.writeFile(tempPng, Buffer.from(pngBase64, "base64"));

    try {
      const res = await readImageFile(tempPng);
      expect(res.mimeType).toBe("image/png");
      expect(res.width).toBe(1);
      expect(res.height).toBe(1);
      expect(res.base64).toBe(pngBase64);
    } finally {
      await fs.unlink(tempPng);
    }
  });

  it("should reject non-image file or missing file", async () => {
    await expect(readImageFile("non-existent-image.png")).rejects.toThrow("Image file not found");
  });

  it("should capture screenshot on Windows without error", async () => {
    if (process.platform !== "win32") return;
    const result = await captureScreenshot({ screenMode: "primary" });
    expect(result.mimeType).toBe("image/png");
    expect(result.base64.length).toBeGreaterThan(100);
    expect(result.bytes).toBeGreaterThan(100);
    expect(result.capturedAt).toBeGreaterThan(0);
    expect(result.desktopGeometry).toBeDefined();
    expect(result.desktopGeometry?.scaleX).toBeGreaterThan(0);
  }, 20_000);

  it("supports vision-sized JPEG downscaling and maps image-space coordinates back to multi-monitor desktop pixels", async () => {
    setLastScreenshotGeometry(undefined);
    expect(() => mapImageToDesktopCoords(10, 20)).toThrow(/capture_screenshot/i);

    const mapped = mapImageToDesktopCoords(100, 50, {
      originX: -1920,
      originY: -100,
      desktopWidth: 3840,
      desktopHeight: 2160,
      imageWidth: 1920,
      imageHeight: 1080,
      scaleX: 2,
      scaleY: 2
    });
    expect(mapped.desktopX).toBe(-1720);
    expect(mapped.desktopY).toBe(0);

    if (process.platform !== "win32") return;
    const scaled = await captureScreenshot({
      screenMode: "primary",
      maxEdge: 800,
      format: "jpeg",
      quality: 75
    });
    expect(scaled.mimeType).toBe("image/jpeg");
    expect(scaled.width).toBeDefined();
    expect(scaled.height).toBeDefined();
    expect(Math.max(scaled.width!, scaled.height!)).toBeLessThanOrEqual(800);
    expect(scaled.desktopGeometry?.imageWidth).toBe(scaled.width);
    expect(scaled.desktopGeometry?.imageHeight).toBe(scaled.height);
  }, 20_000);

  it("extracts Set-of-Mark boxes from accessibility tree and draws numbered overlays on screenshot", async () => {
    const sampleState = {
      window: { bounds: { x: 100, y: 50, width: 800, height: 600 } },
      elements: [
        { element_token: "tok_1", role: "Button", label: "Save", bounds: { x: 140, y: 90, width: 120, height: 40 } },
        { element_token: "tok_2", role: "TextField", name: "Search", bounds: { x: 300, y: 90, width: 240, height: 36 } },
        { element_token: "tok_tiny", role: "Unknown", bounds: { x: 100, y: 50, width: 2, height: 2 } }
      ]
    };

    const boxes = extractAnnotatableBoxes(sampleState, 400, 300);
    expect(boxes).toHaveLength(2);
    expect(boxes[0]).toMatchObject({
      index: 1,
      x: 20,
      y: 20,
      width: 60,
      height: 20,
      elementToken: "tok_1",
      role: "Button",
      label: "Save"
    });
    expect(boxes[1]).toMatchObject({
      index: 2,
      x: 100,
      y: 20,
      width: 120,
      height: 18,
      elementToken: "tok_2"
    });

    if (process.platform !== "win32") return;
    const shot = await captureScreenshot({ screenMode: "primary", maxEdge: 640, format: "png" });
    const overlaid = await annotateImageWithBoxes(shot.base64, shot.mimeType, boxes);
    expect(overlaid.annotated).toBe(true);
    expect(overlaid.mimeType).toBe("image/png");
    expect(overlaid.base64.length).toBeGreaterThan(100);
    expect(overlaid.base64).not.toBe(shot.base64);
  }, 20_000);
});

import crypto from "node:crypto";
import { execFile, execSync } from "node:child_process";
import fs from "node:fs";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { tryFastPrimaryJpegScreenshot } from "./capture-helper.js";
import { findWindowsDesktopBinary } from "./desktop-helper.js";
import { resolveAgentTempDir } from "./temp-dir.js";
import { dispatchSecureDesktopBridge } from "./windows-secure-desktop.js";
import type { DesktopGeometry, ImageResult, ScreenshotParams, ScreenshotResult } from "../shared/visual-types.js";

let lastScreenshotGeometry: DesktopGeometry | undefined;

export function getLastScreenshotGeometry(): DesktopGeometry | undefined {
  return lastScreenshotGeometry;
}

export function setLastScreenshotGeometry(geometry: DesktopGeometry | undefined): void {
  lastScreenshotGeometry = geometry;
}

export function mapImageToDesktopCoords(
  imageX: number,
  imageY: number,
  geometry: DesktopGeometry | undefined = lastScreenshotGeometry
): { desktopX: number; desktopY: number; geometry: DesktopGeometry } {
  if (!Number.isFinite(imageX) || !Number.isFinite(imageY)) {
    throw new Error("x and y coordinates must be finite numbers.");
  }
  if (!geometry) {
    throw new Error(
      "No recent screenshot geometry available for coordinateSpace='image'. Call capture_screenshot first or pass coordinateSpace='desktop'."
    );
  }
  const desktopX = Math.round(geometry.originX + imageX * geometry.scaleX);
  const desktopY = Math.round(geometry.originY + imageY * geometry.scaleY);
  return { desktopX, desktopY, geometry };
}

function parseLastJsonLine(stdout: string): Record<string, unknown> | null {
  const lines = stdout
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.startsWith("{") && l.endsWith("}"));
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {}
  }
  return null;
}

const execFileAsync = promisify(execFile);

const SUPPORTED_EXTENSIONS: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml"
};

const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10MB limit

function parseImageDimensions(buffer: Buffer, ext: string): { width?: number; height?: number } {
  try {
    if (ext === ".png" && buffer.length >= 24) {
      if (buffer.toString("ascii", 12, 16) === "IHDR") {
        return {
          width: buffer.readUInt32BE(16),
          height: buffer.readUInt32BE(20)
        };
      }
    } else if ((ext === ".jpg" || ext === ".jpeg") && buffer.length > 4) {
      let offset = 2;
      while (offset < buffer.length) {
        if (buffer[offset] !== 0xff) break;
        const marker = buffer[offset + 1];
        if (marker >= 0xc0 && marker <= 0xc2 && offset + 9 < buffer.length) {
          return {
            height: buffer.readUInt16BE(offset + 5),
            width: buffer.readUInt16BE(offset + 7)
          };
        }
        const length = buffer.readUInt16BE(offset + 2);
        offset += 2 + length;
      }
    } else if (ext === ".gif" && buffer.length >= 10) {
      return {
        width: buffer.readUInt16LE(6),
        height: buffer.readUInt16LE(8)
      };
    } else if (ext === ".svg") {
      const svgStr = buffer.toString("utf8", 0, Math.min(buffer.length, 2048));
      const widthMatch = svgStr.match(/width=["'](\d+(?:\.\d+)?)(?:px)?["']/i);
      const heightMatch = svgStr.match(/height=["'](\d+(?:\.\d+)?)(?:px)?["']/i);
      return {
        width: widthMatch ? parseFloat(widthMatch[1]) : undefined,
        height: heightMatch ? parseFloat(heightMatch[1]) : undefined
      };
    }
  } catch {
    // Best-effort dimensions
  }
  return {};
}

export async function readImageFile(filePath: string): Promise<ImageResult> {
  const resolvedPath = path.resolve(filePath);

  let stat;
  try {
    stat = await fsp.stat(resolvedPath);
  } catch {
    throw new Error(`Image file not found: ${resolvedPath}`);
  }

  if (!stat.isFile()) {
    throw new Error(`Path is not a regular file: ${resolvedPath}`);
  }

  if (stat.size > MAX_IMAGE_BYTES) {
    throw new Error(`Image exceeds maximum allowed size of 10MB (${stat.size} bytes): ${resolvedPath}`);
  }

  const ext = path.extname(resolvedPath).toLowerCase();
  const mimeType = SUPPORTED_EXTENSIONS[ext];
  if (!mimeType) {
    throw new Error(
      `Unsupported image extension "${ext}". Supported: ${Object.keys(SUPPORTED_EXTENSIONS).join(", ")}`
    );
  }

  const buffer = await fsp.readFile(resolvedPath);
  const base64 = buffer.toString("base64");
  const dimensions = parseImageDimensions(buffer, ext);

  return {
    base64,
    mimeType,
    bytes: stat.size,
    ...dimensions
  };
}

export async function captureScreenshot(params: ScreenshotParams = {}): Promise<ScreenshotResult> {
  const tempId = crypto.randomBytes(6).toString("hex");
  const requestedFormat = params.format === "jpeg" ? "jpeg" : "png";
  // Linux grim/import path always writes PNG unless converted; keep extension/mimeType truthful
  const format = process.platform === "linux" ? "png" : requestedFormat;
  const ext = format === "jpeg" ? ".jpg" : ".png";
  const tempPath = path.join(resolveAgentTempDir(), `nomsod-screenshot-${tempId}${ext}`);
  const rawScreenMode = params.screenMode ?? "primary";
  if (rawScreenMode !== "primary" && rawScreenMode !== "virtual") {
    throw new Error(`Invalid screenMode: ${String(rawScreenMode)}. Expected 'primary' or 'virtual'.`);
  }
  const screenMode: "primary" | "virtual" = rawScreenMode;
  const maxEdge =
    typeof params.maxEdge === "number" && Number.isFinite(params.maxEdge)
      ? Math.max(0, Math.min(8192, Math.trunc(params.maxEdge)))
      : 0;
  const quality =
    typeof params.quality === "number" && Number.isFinite(params.quality)
      ? Math.max(1, Math.min(100, Math.trunc(params.quality)))
      : 82;

  let desktopGeometry: DesktopGeometry | undefined;
  let desktopName: string | undefined;
  let secureDesktop: boolean | undefined;
  let viaBootAgentBridge: boolean | undefined;
  let bridgedTempPath: string | undefined;

  const parseGeometryFromObj = (g: Record<string, unknown> | null): DesktopGeometry | undefined => {
    if (
      g &&
      typeof g.originX === "number" &&
      typeof g.originY === "number" &&
      typeof g.desktopWidth === "number" &&
      typeof g.desktopHeight === "number" &&
      typeof g.imageWidth === "number" &&
      typeof g.imageHeight === "number" &&
      g.imageWidth > 0 &&
      g.imageHeight > 0
    ) {
      return {
        originX: g.originX,
        originY: g.originY,
        desktopWidth: g.desktopWidth,
        desktopHeight: g.desktopHeight,
        imageWidth: g.imageWidth,
        imageHeight: g.imageHeight,
        scaleX: Math.round((g.desktopWidth / g.imageWidth) * 10000) / 10000,
        scaleY: Math.round((g.desktopHeight / g.imageHeight) * 10000) / 10000
      };
    }
    return undefined;
  };

  try {
    // Fast path: persistent Rust DXGI/ScreenCaptureKit ring buffer for primary JPEG screenshots.
    if (screenMode === "primary" && format === "jpeg") {
      const fast = await tryFastPrimaryJpegScreenshot({ maxEdge, quality });
      if (fast) {
        const fastGeometry: DesktopGeometry = {
          originX: fast.originX,
          originY: fast.originY,
          desktopWidth: fast.originalWidth,
          desktopHeight: fast.originalHeight,
          imageWidth: fast.width,
          imageHeight: fast.height,
          scaleX: Math.round((fast.originalWidth / fast.width) * 10000) / 10000,
          scaleY: Math.round((fast.originalHeight / fast.height) * 10000) / 10000
        };
        lastScreenshotGeometry = fastGeometry;
        return {
          base64: fast.base64,
          mimeType: fast.mimeType,
          bytes: fast.bytes,
          width: fast.width,
          height: fast.height,
          capturedAt: fast.capturedAtMs,
          desktopGeometry: fastGeometry
        };
      }
    }

    if (process.platform === "win32") {
      let winCaptured = false;
      let winSecureBlocked = false;

      const desktopBin = findWindowsDesktopBinary();
      if (desktopBin) {
        try {
          const { stdout } = await execFileAsync(
            desktopBin,
            ["screenshot", tempPath, screenMode, format, String(maxEdge), String(quality)],
            { encoding: "utf8", timeout: 15_000, windowsHide: true }
          );
          const parsed = parseLastJsonLine(stdout);
          if (parsed?.ok === true && fs.existsSync(tempPath)) {
            desktopGeometry = parseGeometryFromObj(parsed);
            if (typeof parsed.desktopName === "string" && parsed.desktopName) {
              desktopName = parsed.desktopName;
            }
            if (typeof parsed.secureDesktop === "boolean") {
              secureDesktop = parsed.secureDesktop;
            }
            winCaptured = true;
          } else if (parsed?.secureDesktopBlocked === true) {
            winSecureBlocked = true;
          }
        } catch {
          // Fall back to PowerShell capture below if native binary fails unexpectedly
        }
      }

      if (winSecureBlocked) {
        const bridged = await dispatchSecureDesktopBridge(
          process.cwd(),
          "screenshot",
          [screenMode, format, String(maxEdge), String(quality)],
          12_000
        );
        if (bridged.ok !== true || typeof bridged.outputPath !== "string" || !fs.existsSync(bridged.outputPath)) {
          throw new Error(
            typeof bridged.error === "string" && bridged.error
              ? bridged.error
              : "NomsodMCP-BootAgent secure desktop screenshot failed."
          );
        }
        bridgedTempPath = bridged.outputPath;
        desktopGeometry = parseGeometryFromObj(bridged);
        if (typeof bridged.desktopName === "string" && bridged.desktopName) {
          desktopName = bridged.desktopName;
        }
        secureDesktop = typeof bridged.secureDesktop === "boolean" ? bridged.secureDesktop : true;
        viaBootAgentBridge = true;
        winCaptured = true;
      }

      if (!winCaptured) {
      const escapedTempPath = tempPath.replace(/'/g, "''");
      const psScript = `
        Add-Type -AssemblyName System.Drawing, System.Windows.Forms
        try {
          Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class NomsodDpi {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@ -ErrorAction SilentlyContinue | Out-Null
          if (-not [NomsodDpi]::SetProcessDpiAwarenessContext([IntPtr](-4))) {
            [NomsodDpi]::SetProcessDPIAware() | Out-Null
          }
        } catch {
          try { [NomsodDpi]::SetProcessDPIAware() | Out-Null } catch {}
        }
        $bounds = if ('${screenMode}' -eq 'virtual') {
          [System.Windows.Forms.SystemInformation]::VirtualScreen
        } else {
          [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
        }
        $srcBmp = $null
        $srcGfx = $null
        $outBmp = $null
        $dstGfx = $null
        $encParams = $null
        $encParam = $null
        try {
          $srcBmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
          $srcGfx = [System.Drawing.Graphics]::FromImage($srcBmp)
          $srcGfx.CopyFromScreen($bounds.X, $bounds.Y, 0, 0, $bounds.Size)
          $outW = $bounds.Width
          $outH = $bounds.Height
          $maxEdge = ${maxEdge}
          if ($maxEdge -gt 0 -and ([Math]::Max($outW, $outH) -gt $maxEdge)) {
            $ratio = $maxEdge / [double][Math]::Max($outW, $outH)
            $outW = [Math]::Max(1, [int][Math]::Round($outW * $ratio))
            $outH = [Math]::Max(1, [int][Math]::Round($outH * $ratio))
          }
          $outBmp = $srcBmp
          if ($outW -ne $bounds.Width -or $outH -ne $bounds.Height) {
            $outBmp = New-Object System.Drawing.Bitmap $outW, $outH
            $dstGfx = [System.Drawing.Graphics]::FromImage($outBmp)
            $dstGfx.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $dstGfx.DrawImage($srcBmp, 0, 0, $outW, $outH)
          }
          if ('${format}' -eq 'jpeg') {
            $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
            $encParams = New-Object System.Drawing.Imaging.EncoderParameters 1
            $encParam = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), ([long]${quality})
            $encParams.Param[0] = $encParam
            $outBmp.Save('${escapedTempPath}', $codec, $encParams)
          } else {
            $outBmp.Save('${escapedTempPath}', [System.Drawing.Imaging.ImageFormat]::Png)
          }
        } finally {
          if ($encParam) { $encParam.Dispose() }
          if ($encParams) { $encParams.Dispose() }
          if ($dstGfx) { $dstGfx.Dispose() }
          if ($outBmp -and ($outBmp -ne $srcBmp)) { $outBmp.Dispose() }
          if ($srcGfx) { $srcGfx.Dispose() }
          if ($srcBmp) { $srcBmp.Dispose() }
        }
        [PSCustomObject]@{
          originX = $bounds.X
          originY = $bounds.Y
          desktopWidth = $bounds.Width
          desktopHeight = $bounds.Height
          imageWidth = $outW
          imageHeight = $outH
        } | ConvertTo-Json -Compress
      `;
      const encoded = Buffer.from(psScript, "utf16le").toString("base64");
      try {
        const { stdout } = await execFileAsync("powershell.exe", [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-WindowStyle",
          "Hidden",
          "-EncodedCommand",
          encoded
        ], {
          timeout: 15_000,
          windowsHide: true
        });
        const g = parseLastJsonLine(stdout);
        desktopGeometry = parseGeometryFromObj(g);
      } catch (psErr) {
        const errMsg = psErr instanceof Error ? psErr.message : String(psErr);
        if (/handle is invalid|CopyFromScreen|Win32Exception/i.test(errMsg)) {
          const bridged = await dispatchSecureDesktopBridge(
            process.cwd(),
            "screenshot",
            [screenMode, format, String(maxEdge), String(quality)],
            12_000
          );
          if (bridged.ok !== true || typeof bridged.outputPath !== "string" || !fs.existsSync(bridged.outputPath)) {
            throw new Error(
              typeof bridged.error === "string" && bridged.error
                ? bridged.error
                : "NomsodMCP-BootAgent secure desktop screenshot failed."
            );
          }
          bridgedTempPath = bridged.outputPath;
          desktopGeometry = parseGeometryFromObj(bridged);
          if (typeof bridged.desktopName === "string" && bridged.desktopName) {
            desktopName = bridged.desktopName;
          }
          secureDesktop = typeof bridged.secureDesktop === "boolean" ? bridged.secureDesktop : true;
          viaBootAgentBridge = true;
        } else {
          throw psErr;
        }
      }
      }
    } else if (process.platform === "darwin") {
      const rawPng = path.join(resolveAgentTempDir(), `nomsod-screenshot-raw-${tempId}.png`);
      try {
        await execFileAsync("/usr/sbin/screencapture", ["-x", rawPng], { timeout: 15_000 });
        // Query logical point bounds from CoreGraphics (CGEvent uses logical points, not Retina 2x pixels)
        let logicalBounds: { x: number; y: number; width: number; height: number } | null = null;
        try {
          const jxa = `ObjC.import('CoreGraphics'); var b = $.CGDisplayBounds($.CGMainDisplayID()); JSON.stringify({ x: b.origin.x, y: b.origin.y, width: b.size.width, height: b.size.height });`;
          const { stdout: boundsOut } = await execFileAsync("/usr/bin/osascript", ["-l", "JavaScript", "-e", jxa], {
            timeout: 5_000
          });
          const parsed = parseLastJsonLine(boundsOut);
          if (
            parsed &&
            typeof parsed.width === "number" &&
            typeof parsed.height === "number" &&
            parsed.width > 0 &&
            parsed.height > 0
          ) {
            logicalBounds = {
              x: typeof parsed.x === "number" ? parsed.x : 0,
              y: typeof parsed.y === "number" ? parsed.y : 0,
              width: parsed.width,
              height: parsed.height
            };
          }
        } catch {}

        const rawBuf = await fsp.readFile(rawPng);
        const origDims = parseImageDimensions(rawBuf, ".png");
        if (maxEdge > 0 || format === "jpeg") {
          const sipsArgs: string[] = [];
          if (maxEdge > 0) sipsArgs.push("-Z", String(maxEdge));
          if (format === "jpeg") sipsArgs.push("-s", "format", "jpeg", "-s", "formatOptions", String(quality));
          sipsArgs.push(rawPng, "--out", tempPath);
          await execFileAsync("/usr/bin/sips", sipsArgs, { timeout: 15_000 });
        } else {
          await fsp.rename(rawPng, tempPath);
        }
        const finalBuf = await fsp.readFile(tempPath);
        const finalDims = parseImageDimensions(finalBuf, ext);
        const targetW = logicalBounds?.width ?? origDims.width;
        const targetH = logicalBounds?.height ?? origDims.height;
        if (targetW && targetH && finalDims.width && finalDims.height) {
          desktopGeometry = {
            originX: logicalBounds?.x ?? 0,
            originY: logicalBounds?.y ?? 0,
            desktopWidth: targetW,
            desktopHeight: targetH,
            imageWidth: finalDims.width,
            imageHeight: finalDims.height,
            scaleX: Math.round((targetW / finalDims.width) * 10000) / 10000,
            scaleY: Math.round((targetH / finalDims.height) * 10000) / 10000
          };
        }
      } finally {
        await fsp.unlink(rawPng).catch(() => undefined);
      }
    } else if (process.platform === "linux") {
      const hasDisplay = process.env.DISPLAY || process.env.WAYLAND_DISPLAY;
      if (!hasDisplay) {
        throw new Error("Linux screenshot failed: No display server found (DISPLAY/WAYLAND_DISPLAY not set).");
      }
      let captured = false;
      if (process.env.WAYLAND_DISPLAY) {
        try {
          await execFileAsync("grim", [tempPath], { timeout: 10_000 });
          captured = true;
        } catch {}
      }
      if (!captured) {
        await execFileAsync("import", ["-window", "root", tempPath], { timeout: 10_000 });
      }
    } else {
      throw new Error(`Screenshot capture is not supported on platform: ${process.platform}`);
    }

    const finalImagePath = bridgedTempPath ?? tempPath;
    if (!fs.existsSync(finalImagePath)) {
      throw new Error("Screenshot capture failed: image file was not generated.");
    }

    const image = await readImageFile(finalImagePath);
    if (!desktopGeometry && image.width && image.height) {
      desktopGeometry = {
        originX: 0,
        originY: 0,
        desktopWidth: image.width,
        desktopHeight: image.height,
        imageWidth: image.width,
        imageHeight: image.height,
        scaleX: 1,
        scaleY: 1
      };
    }
    if (desktopGeometry) {
      lastScreenshotGeometry = desktopGeometry;
    }

    return {
      ...image,
      capturedAt: Date.now(),
      ...(desktopGeometry ? { desktopGeometry } : {}),
      ...(desktopName ? { desktopName } : {}),
      ...(typeof secureDesktop === "boolean" ? { secureDesktop } : {}),
      ...(viaBootAgentBridge ? { viaBootAgentBridge: true } : {})
    };
  } finally {
    try {
      if (fs.existsSync(tempPath)) {
        await fsp.unlink(tempPath);
      }
    } catch {}
    try {
      if (bridgedTempPath && fs.existsSync(bridgedTempPath)) {
        await fsp.unlink(bridgedTempPath);
      }
    } catch {}
  }
}

export interface AnnotatedElementBox {
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
  elementToken?: string;
  role?: string;
  label?: string;
}

function readRect(obj: Record<string, unknown>): { x: number; y: number; width: number; height: number } | null {
  const candidate =
    (obj.bounds && typeof obj.bounds === "object" ? obj.bounds : null) ??
    (obj.frame && typeof obj.frame === "object" ? obj.frame : null) ??
    (obj.rect && typeof obj.rect === "object" ? obj.rect : null);
  if (!candidate || Array.isArray(candidate)) return null;
  const r = candidate as Record<string, unknown>;
  const x = typeof r.x === "number" ? r.x : typeof r.left === "number" ? r.left : NaN;
  const y = typeof r.y === "number" ? r.y : typeof r.top === "number" ? r.top : NaN;
  const width =
    typeof r.width === "number"
      ? r.width
      : typeof r.w === "number"
        ? r.w
        : typeof r.right === "number" && Number.isFinite(x)
          ? r.right - x
          : NaN;
  const height =
    typeof r.height === "number"
      ? r.height
      : typeof r.h === "number"
        ? r.h
        : typeof r.bottom === "number" && Number.isFinite(y)
          ? r.bottom - y
          : NaN;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) {
    return null;
  }
  if (width < 4 || height < 4) return null;
  return { x, y, width, height };
}

export function extractAnnotatableBoxes(
  data: unknown,
  imageWidth: number,
  imageHeight: number,
  maxBoxes = 60
): AnnotatedElementBox[] {
  if (!data || typeof data !== "object" || imageWidth <= 0 || imageHeight <= 0) return [];
  const root = data as Record<string, unknown>;
  const windowObj =
    root.window && typeof root.window === "object" && !Array.isArray(root.window)
      ? (root.window as Record<string, unknown>)
      : root;
  const winRect = readRect(windowObj);
  const originX = winRect ? winRect.x : 0;
  const originY = winRect ? winRect.y : 0;
  const scaleX = winRect && winRect.width > 0 ? imageWidth / winRect.width : 1;
  const scaleY = winRect && winRect.height > 0 ? imageHeight / winRect.height : 1;

  const collected: AnnotatedElementBox[] = [];
  const seenKeys = new Set<string>();
  const visited = new Set<object>();

  const walk = (node: unknown) => {
    if (collected.length >= maxBoxes) return;
    if (!node || typeof node !== "object") return;
    if (visited.has(node as object)) return;
    visited.add(node as object);

    if (Array.isArray(node)) {
      for (const item of node) {
        if (collected.length >= maxBoxes) break;
        walk(item);
      }
      return;
    }

    const rec = node as Record<string, unknown>;
    const token =
      typeof rec.element_token === "string"
        ? rec.element_token
        : typeof rec.elementToken === "string"
          ? rec.elementToken
          : typeof rec.token === "string"
            ? rec.token
            : undefined;
    const role = typeof rec.role === "string" ? rec.role : undefined;
    const label =
      typeof rec.label === "string"
        ? rec.label
        : typeof rec.name === "string"
          ? rec.name
          : typeof rec.title === "string"
            ? rec.title
            : undefined;

    if (token || (role && rec !== root && rec !== windowObj)) {
      const rect = readRect(rec);
      if (rect) {
        const relX = Math.round((rect.x - originX) * scaleX);
        const relY = Math.round((rect.y - originY) * scaleY);
        const relW = Math.round(rect.width * scaleX);
        const relH = Math.round(rect.height * scaleY);
        if (
          relW >= 6 &&
          relH >= 6 &&
          relX + relW > 0 &&
          relY + relH > 0 &&
          relX < imageWidth &&
          relY < imageHeight
        ) {
          const cx = Math.max(0, Math.min(imageWidth - 1, relX));
          const cy = Math.max(0, Math.min(imageHeight - 1, relY));
          const right = Math.min(imageWidth, relX + relW);
          const bottom = Math.min(imageHeight, relY + relH);
          const cw = Math.max(0, right - cx);
          const ch = Math.max(0, bottom - cy);
          const dedupKey = `${Math.round(cx / 4)}:${Math.round(cy / 4)}:${Math.round(cw / 4)}:${Math.round(ch / 4)}`;
          if (cw >= 6 && ch >= 6 && !seenKeys.has(dedupKey)) {
            seenKeys.add(dedupKey);
            collected.push({
              index: collected.length + 1,
              x: cx,
              y: cy,
              width: cw,
              height: ch,
              ...(token ? { elementToken: token } : {}),
              ...(role ? { role } : {}),
              ...(label ? { label: label.slice(0, 80) } : {})
            });
          }
        }
      }
    }

    for (const key of ["elements", "tree", "accessibility_tree", "accessibilityTree", "children", "nodes"]) {
      if (rec[key] !== undefined && collected.length < maxBoxes) {
        walk(rec[key]);
      }
    }
  };

  walk(root);
  return collected;
}

export async function annotateImageWithBoxes(
  imageBase64: string,
  mimeType: string,
  boxes: AnnotatedElementBox[]
): Promise<{ base64: string; mimeType: string; annotated: boolean }> {
  if (!boxes.length || !imageBase64) {
    return { base64: imageBase64, mimeType, annotated: false };
  }
  const isJpeg = mimeType === "image/jpeg";
  const ext = isJpeg ? ".jpg" : ".png";
  const tempId = crypto.randomBytes(6).toString("hex");
  const inPath = path.join(resolveAgentTempDir(), `nomsod-som-in-${tempId}${ext}`);
  const outPath = path.join(resolveAgentTempDir(), `nomsod-som-out-${tempId}${ext}`);
  const boxesPath = path.join(resolveAgentTempDir(), `nomsod-som-boxes-${tempId}.json`);

  try {
    await fsp.writeFile(inPath, Buffer.from(imageBase64, "base64"));
    await fsp.writeFile(
      boxesPath,
      JSON.stringify(boxes.map(b => ({ index: b.index, x: b.x, y: b.y, w: b.width, h: b.height }))),
      "utf8"
    );

    if (process.platform === "win32") {
      const esc = (p: string) => p.replace(/'/g, "''");
      const psScript = `
        Add-Type -AssemblyName System.Drawing
        $boxes = Get-Content -LiteralPath '${esc(boxesPath)}' -Raw | ConvertFrom-Json
        if ($boxes -and -not ($boxes -is [System.Array])) { $boxes = @($boxes) }
        $srcImg = $null
        $bmp = $null
        $gfx = $null
        $font = $null
        $pen = $null
        $bgBrush = $null
        $txtBrush = $null
        try {
          $srcImg = [System.Drawing.Image]::FromFile('${esc(inPath)}')
          $bmp = New-Object System.Drawing.Bitmap $srcImg.Width, $srcImg.Height
          $gfx = [System.Drawing.Graphics]::FromImage($bmp)
          $gfx.DrawImage($srcImg, 0, 0, $srcImg.Width, $srcImg.Height)
          $gfx.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
          $font = New-Object System.Drawing.Font('Consolas', 10, [System.Drawing.FontStyle]::Bold)
          $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(230, 239, 68, 68), 2)
          $bgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(220, 220, 38, 38))
          $txtBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
          foreach ($b in $boxes) {
            $gfx.DrawRectangle($pen, [int]$b.x, [int]$b.y, [int]$b.w, [int]$b.h)
            $label = [string]$b.index
            $sz = $gfx.MeasureString($label, $font)
            $bw = [int][Math]::Ceiling($sz.Width) + 2
            $bh = [int][Math]::Ceiling($sz.Height)
            $lx = [int]$b.x
            $ly = [Math]::Max(0, [int]$b.y - $bh)
            $gfx.FillRectangle($bgBrush, $lx, $ly, $bw, $bh)
            $gfx.DrawString($label, $font, $txtBrush, $lx + 1, $ly)
          }
          $fmt = if ('${isJpeg ? "jpeg" : "png"}' -eq 'jpeg') { [System.Drawing.Imaging.ImageFormat]::Jpeg } else { [System.Drawing.Imaging.ImageFormat]::Png }
          $bmp.Save('${esc(outPath)}', $fmt)
        } finally {
          if ($txtBrush) { $txtBrush.Dispose() }
          if ($bgBrush) { $bgBrush.Dispose() }
          if ($pen) { $pen.Dispose() }
          if ($font) { $font.Dispose() }
          if ($gfx) { $gfx.Dispose() }
          if ($bmp) { $bmp.Dispose() }
          if ($srcImg) { $srcImg.Dispose() }
        }
      `;
      const encoded = Buffer.from(psScript, "utf16le").toString("base64");
      await execFileAsync(
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
        { timeout: 15_000, windowsHide: true }
      );
    } else if (process.platform === "darwin") {
      const jxa = `
        ObjC.import('AppKit');
        ObjC.import('Foundation');
        var boxesData = $.NSString.stringWithContentsOfFileEncodingError(${JSON.stringify(boxesPath)}, $.NSUTF8StringEncoding, null);
        var boxes = JSON.parse(ObjC.unwrap(boxesData));
        var img = $.NSImage.alloc.initWithContentsOfFile(${JSON.stringify(inPath)});
        var size = img.size;
        var scaleX = 1.0;
        var scaleY = 1.0;
        var reps = img.representations;
        if (reps && reps.count > 0) {
          var firstRep = reps.objectAtIndex(0);
          var pxW = Number(firstRep.pixelsWide || 0);
          var pxH = Number(firstRep.pixelsHigh || 0);
          if (pxW > 0 && pxH > 0 && size.width > 0 && size.height > 0) {
            scaleX = size.width / pxW;
            scaleY = size.height / pxH;
          }
        }
        img.lockFocus;
        var strokeColor = $.NSColor.colorWithCalibratedRedGreenBlueAlpha(0.94, 0.27, 0.27, 0.9);
        var fillColor = $.NSColor.colorWithCalibratedRedGreenBlueAlpha(0.86, 0.15, 0.15, 0.9);
        var font = $.NSFont.boldSystemFontOfSize(11);
        var attrs = $.NSDictionary.dictionaryWithObjectsForKeys([font, $.NSColor.whiteColor], [$.NSFontAttributeName, $.NSForegroundColorAttributeName]);
        for (var i = 0; i < boxes.length; i++) {
          var b = boxes[i];
          var bx = b.x * scaleX;
          var by = b.y * scaleY;
          var bw = b.w * scaleX;
          var bh = b.h * scaleY;
          var flipY = size.height - by - bh;
          strokeColor.setStroke;
          var path = $.NSBezierPath.bezierPathWithRect($.NSMakeRect(bx, flipY, bw, bh));
          path.setLineWidth(2);
          path.stroke;
          var text = $(String(b.index));
          var ts = text.sizeWithAttributes(attrs);
          var badgeY = Math.min(size.height - ts.height, flipY + bh);
          fillColor.setFill;
          $.NSBezierPath.fillRect($.NSMakeRect(bx, badgeY, ts.width + 4, ts.height));
          text.drawAtPointWithAttributes($.NSMakePoint(bx + 2, badgeY), attrs);
        }
        img.unlockFocus;
        var tiff = img.TIFFRepresentation;
        var rep = $.NSBitmapImageRep.imageRepWithData(tiff);
        var fileType = ${isJpeg ? "$.NSBitmapImageFileTypeJPEG" : "$.NSBitmapImageFileTypePNG"};
        var outData = rep.representationUsingTypeProperties(fileType, $.NSDictionary.dictionary);
        outData.writeToFileAtomically(${JSON.stringify(outPath)}, true);
      `;
      await execFileAsync("/usr/bin/osascript", ["-l", "JavaScript", "-e", jxa], { timeout: 15_000 });
    } else {
      return { base64: imageBase64, mimeType, annotated: false };
    }

    if (!fs.existsSync(outPath)) {
      return { base64: imageBase64, mimeType, annotated: false };
    }
    const outBuf = await fsp.readFile(outPath);
    return { base64: outBuf.toString("base64"), mimeType, annotated: true };
  } catch {
    return { base64: imageBase64, mimeType, annotated: false };
  } finally {
    await fsp.unlink(inPath).catch(() => undefined);
    await fsp.unlink(outPath).catch(() => undefined);
    await fsp.unlink(boxesPath).catch(() => undefined);
  }
}

export function getImageDimensionsFromBase64(base64: string, mimeType: string): { width?: number; height?: number } {
  const ext = mimeType === "image/jpeg" ? ".jpg" : ".png";
  return parseImageDimensions(Buffer.from(base64, "base64"), ext);
}

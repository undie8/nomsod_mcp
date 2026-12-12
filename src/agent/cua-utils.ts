import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CuaImageBlock, CuaToolCallResult } from "../shared/cua-types.js";

export const MCP_PROTOCOL_VERSION = "2025-06-18";
export const DEFAULT_CALL_TIMEOUT_MS = 30_000;
export const MAX_CALL_TIMEOUT_MS = 240_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
export const DEFAULT_STDERR_TAIL_BYTES = 8 * 1024;
export const CLOSE_GRACE_MS = 1_500;
export const SAFE_TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;

export function isCuaEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.NOMSOD_CUA_ENABLED || "").trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off";
}

export function getCuaInstallHint(platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    return "Install Cua Driver in PowerShell: irm https://cua.ai/driver/install.ps1 | iex (then verify with `cua-driver permissions status`, or set NOMSOD_CUA_BIN).";
  }
  if (platform === "darwin") {
    return "Install Cua Driver in Terminal: /bin/bash -c \"$(curl -fsSL https://cua.ai/driver/install.sh)\" && cua-driver permissions grant (enable Accessibility & Screen Recording, or set NOMSOD_CUA_BIN).";
  }
  return "Install Cua Driver: /bin/bash -c \"$(curl -fsSL https://cua.ai/driver/install.sh)\" && cua-driver serve (or set NOMSOD_CUA_BIN).";
}

export function isExistingFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export function findCuaDriverBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string | null {
  const override = env.NOMSOD_CUA_BIN?.trim();
  if (override) {
    return isExistingFile(override) ? override : null;
  }

  const exeNames =
    platform === "win32"
      ? ["cua-driver.exe", "cua-driver.cmd", "cua-driver.bat", "cua-driver"]
      : ["cua-driver"];

  const rawPath = env.PATH || env.Path || "";
  if (rawPath) {
    const dirs = rawPath.split(path.delimiter).map(d => d.trim()).filter(Boolean);
    for (const dir of dirs) {
      for (const name of exeNames) {
        const candidate = path.join(dir, name);
        if (isExistingFile(candidate)) return candidate;
      }
    }
  }

  const home = os.homedir();
  const fallbacks: string[] = [];
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const userProfile = env.USERPROFILE || home;
    fallbacks.push(
      path.join(localAppData, "Programs", "Cua", "cua-driver", "bin", "cua-driver.exe"),
      path.join(userProfile, ".cua-driver", "packages", "current", "cua-driver.exe"),
      path.join(localAppData, "cua-driver", "cua-driver.exe"),
      path.join(localAppData, "Programs", "cua-driver", "cua-driver.exe"),
      path.join(userProfile, ".local", "bin", "cua-driver.exe"),
      path.join(userProfile, ".cargo", "bin", "cua-driver.exe")
    );
  } else if (platform === "darwin") {
    fallbacks.push(
      path.join(home, ".local", "bin", "cua-driver"),
      "/opt/homebrew/bin/cua-driver",
      "/usr/local/bin/cua-driver",
      "/Applications/CuaDriver.app/Contents/MacOS/cua-driver",
      path.join(home, "Applications", "CuaDriver.app", "Contents", "MacOS", "cua-driver"),
      "/Applications/Cua Spaces.app/Contents/Resources/cua-driver",
      path.join(home, ".cargo", "bin", "cua-driver")
    );
  } else {
    fallbacks.push(
      path.join(home, ".local", "bin", "cua-driver"),
      "/usr/local/bin/cua-driver",
      "/usr/bin/cua-driver",
      path.join(home, ".cargo", "bin", "cua-driver")
    );
  }

  for (const candidate of fallbacks) {
    if (isExistingFile(candidate)) return candidate;
  }

  return null;
}

export function compactArgs(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

export function clampTimeout(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), 1_000), MAX_CALL_TIMEOUT_MS);
}

export function parseIdleTimeout(env: NodeJS.ProcessEnv): number {
  const raw = env.NOMSOD_CUA_IDLE_MS?.trim();
  if (!raw) return DEFAULT_IDLE_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_IDLE_TIMEOUT_MS;
  return Math.trunc(parsed);
}

export function summarizeActionDescription(description?: string): string | undefined {
  if (!description) return undefined;
  const firstLine = description.trim().split(/\r?\n/)[0]?.trim() || "";
  if (!firstLine) return undefined;
  const sentenceMatch = firstLine.match(/^(.+?[.!?])(?:\s|$)/);
  const candidate = sentenceMatch ? sentenceMatch[1].trim() : firstLine;
  if (candidate.length <= 120) return candidate;
  return `${candidate.slice(0, 117).trimEnd()}...`;
}

export function tryParseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const first = trimmed[0];
  if (first !== "{" && first !== "[") return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

export function normalizeMcpToolResult(
  tool: string,
  raw: unknown,
  durationMs: number
): CuaToolCallResult {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  const isError = obj.isError === true;
  const content = Array.isArray(obj.content) ? obj.content : [];
  const textParts: string[] = [];
  const images: CuaImageBlock[] = [];

  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const block = item as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
    } else if (block.type === "image" && typeof block.data === "string") {
      const mimeType =
        typeof block.mimeType === "string" && block.mimeType
          ? block.mimeType
          : "image/png";
      images.push({
        data: block.data,
        mimeType,
        bytes: Buffer.byteLength(block.data, "base64")
      });
    }
  }

  const text = textParts.join("\n").trim();
  const parsedText = text ? tryParseJson(text) : undefined;
  const structuredContent = obj.structuredContent !== undefined ? obj.structuredContent : undefined;

  return {
    ok: !isError,
    tool,
    isError,
    text,
    ...(parsedText !== undefined ? { parsedText } : {}),
    ...(structuredContent !== undefined ? { structuredContent } : {}),
    images,
    durationMs,
    ...(isError ? { error: text || `Cua Driver tool '${tool}' returned an error.` } : {})
  };
}

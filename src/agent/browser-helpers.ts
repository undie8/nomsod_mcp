import os from "node:os";
import path from "node:path";
import type { BrowserKeyModifier } from "../shared/browser-types.js";

export type FrameTreeNode = {
  frame: { id: string; name?: string; url?: string };
  childFrames?: FrameTreeNode[];
};

export function flattenFrameTree(
  node: FrameTreeNode | undefined,
  out: Array<{ id: string; parentId?: string; name?: string; url: string }> = [],
  parentId?: string
): Array<{ id: string; parentId?: string; name?: string; url: string }> {
  if (!node?.frame?.id) return out;
  const id = String(node.frame.id);
  out.push({
    id,
    parentId,
    name: typeof node.frame.name === "string" && node.frame.name ? node.frame.name : undefined,
    url: typeof node.frame.url === "string" ? node.frame.url : ""
  });
  if (Array.isArray(node.childFrames)) {
    for (const child of node.childFrames) {
      flattenFrameTree(child, out, id);
    }
  }
  return out;
}

export function safeDiagnosticText(raw: string): string {
  return String(raw || "").slice(0, 1500)
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+/gi, "$1[REDACTED]")
    .replace(/(Basic\s+)[A-Za-z0-9+/=]+/gi, "$1[REDACTED]")
    .replace(/((?:access_token|refresh_token|id_token|api[_-]?key|client_secret|password|authorization|cookie)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[REDACTED]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,})\b/g, "[SECRET REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[JWT REDACTED]");
}

export function isTextualMimeType(mimeType: string | undefined, resourceType: string | undefined): boolean {
  const mime = (mimeType || "").toLowerCase().trim();
  if (mime) {
    if (
      mime.startsWith("text/") ||
      mime.includes("json") ||
      mime.includes("xml") ||
      mime.includes("javascript") ||
      mime.includes("ecmascript") ||
      mime.includes("graphql") ||
      mime.includes("x-www-form-urlencoded")
    ) {
      return true;
    }
    return false;
  }
  const type = (resourceType || "").toLowerCase();
  return type === "xhr" || type === "fetch" || type === "document";
}

const NAMED_BROWSER_KEYS: Record<string, string> = {
  enter: "Enter",
  escape: "Escape",
  esc: "Escape",
  tab: "Tab",
  backspace: "Backspace",
  delete: "Delete",
  del: "Delete",
  insert: "Insert",
  ins: "Insert",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pgup: "PageUp",
  pagedown: "PageDown",
  pgdn: "PageDown",
  arrowleft: "ArrowLeft",
  left: "ArrowLeft",
  arrowup: "ArrowUp",
  up: "ArrowUp",
  arrowright: "ArrowRight",
  right: "ArrowRight",
  arrowdown: "ArrowDown",
  down: "ArrowDown",
  space: "Space",
  spacebar: "Space",
  f1: "F1",
  f2: "F2",
  f3: "F3",
  f4: "F4",
  f5: "F5",
  f6: "F6",
  f7: "F7",
  f8: "F8",
  f9: "F9",
  f10: "F10",
  f11: "F11",
  f12: "F12"
};

export function normalizeBrowserKey(rawKey: string): string {
  if (rawKey === " ") return "Space";
  const lower = rawKey.trim().toLowerCase();
  if (Object.hasOwn(NAMED_BROWSER_KEYS, lower)) {
    return NAMED_BROWSER_KEYS[lower];
  }
  return rawKey;
}

export function resolveBrowserModifier(
  modifier: BrowserKeyModifier,
  platform: NodeJS.Platform = process.platform
): "Alt" | "Control" | "Meta" | "Shift" {
  if (modifier === "Mod" || modifier === "Primary") {
    return platform === "darwin" ? "Meta" : "Control";
  }
  return modifier;
}

export function resolveBrowserSelector(selector: string): string {
  const trimmed = selector.trim();
  const refMatch = /^@(e\d+)$/i.exec(trimmed);
  if (refMatch) {
    return `[data-nomsod-ref="${refMatch[1].toLowerCase()}"]`;
  }
  return selector;
}

export function parseDevToolsActivePort(content: string, expectedPort: number): string | null {
  const lines = content.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  const parsedPort = Number(lines[0]);
  const wsPath = lines[1];
  if (!Number.isInteger(parsedPort) || parsedPort !== expectedPort) return null;
  if (!wsPath.startsWith("/devtools/browser/")) return null;
  return `ws://127.0.0.1:${parsedPort}${wsPath}`;
}

export function devToolsActivePortCandidates(): string[] {
  const candidates: string[] = [];
  const envOverride = process.env.NOMSOD_CHROME_DEVTOOLS_ACTIVE_PORT?.trim();
  if (envOverride) candidates.push(envOverride);

  const home = os.homedir();
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    candidates.push(
      path.join(localAppData, "Google", "Chrome", "User Data", "DevToolsActivePort"),
      path.join(localAppData, "Google", "Chrome Beta", "User Data", "DevToolsActivePort"),
      path.join(localAppData, "Google", "Chrome SxS", "User Data", "DevToolsActivePort"),
      path.join(localAppData, "Microsoft", "Edge", "User Data", "DevToolsActivePort"),
      path.join(localAppData, "BraveSoftware", "Brave-Browser", "User Data", "DevToolsActivePort"),
      path.join(localAppData, "Chromium", "User Data", "DevToolsActivePort")
    );
  } else if (process.platform === "darwin") {
    const appSupport = path.join(home, "Library", "Application Support");
    candidates.push(
      path.join(appSupport, "Google", "Chrome", "DevToolsActivePort"),
      path.join(appSupport, "Google", "Chrome Beta", "DevToolsActivePort"),
      path.join(appSupport, "Google", "Chrome Canary", "DevToolsActivePort"),
      path.join(appSupport, "Microsoft Edge", "DevToolsActivePort"),
      path.join(appSupport, "BraveSoftware", "Brave-Browser", "DevToolsActivePort"),
      path.join(appSupport, "Chromium", "DevToolsActivePort")
    );
  } else {
    const configHome = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
    candidates.push(
      path.join(configHome, "google-chrome", "DevToolsActivePort"),
      path.join(configHome, "google-chrome-beta", "DevToolsActivePort"),
      path.join(configHome, "chromium", "DevToolsActivePort"),
      path.join(configHome, "microsoft-edge", "DevToolsActivePort"),
      path.join(configHome, "BraveSoftware", "Brave-Browser", "DevToolsActivePort")
    );
  }
  return candidates;
}

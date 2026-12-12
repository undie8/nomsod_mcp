import path from "node:path";
import type { ProfileManifestEntry } from "../shared/profile-types.js";
import {
  clipTextSafe,
  isRemoteManifestEntryNewer,
  isWindowsReservedSegment,
  nullProtoRecord
} from "./cluster-sync-utils.js";

export const MANIFEST_FILENAME = ".profile-manifest.json";
export const MAX_PROFILE_FILE_BYTES = 512 * 1024;
export const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
export const MAX_PROFILE_ENTRIES = 1_000;
export const MAX_REMOTE_MANIFEST_ENTRIES = 4_000;
export const MAX_SYNC_BATCH_FILES = 200;
export const MAX_SYNC_BUFFER_BYTES = 16 * 1024 * 1024;
export const MAX_TOMBSTONES = 1_500;
export const FRONTMATTER_PREFIX_BYTES = 16 * 1024;
export const DEFAULT_MAX_POLICY_BYTES = 65_536;
export const MIN_POLICY_BYTES = 1024;
export const MAX_POLICY_BYTES = MAX_PROFILE_FILE_BYTES;
export const DEFAULT_MAX_SKILLS = 100;
export const MAX_SKILLS_CAP = 200;
export const MAX_DESCRIPTION_CHARS = 300;
export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function truncateUtf8(content: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(content, "utf8") <= maxBytes) {
    return { text: content, truncated: false };
  }

  let low = 0;
  let high = content.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(content.slice(0, mid), "utf8") <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }

  if (low > 0) {
    const lastCode = content.charCodeAt(low - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      low -= 1;
    }
  }

  return { text: content.slice(0, low), truncated: true };
}

export function validateSkillName(raw: string): string {
  const normalized = (raw || "").trim().toLowerCase();
  if (!SKILL_NAME_RE.test(normalized) || isWindowsReservedSegment(normalized)) {
    throw new Error(
      `Invalid skill name "${raw}". Use 1-64 lowercase letters, digits, hyphens, or underscores (non-reserved).`
    );
  }
  return normalized;
}

export function validateSkillSubpath(raw?: string): string {
  if (raw === undefined || raw === "") return "SKILL.md";
  const cleaned = raw.trim().replace(/\\/g, "/");
  if (!cleaned || cleaned.startsWith("/") || cleaned.endsWith("/")) {
    throw new Error(`Invalid skill file path: ${raw.slice(0, 64)}`);
  }
  if (cleaned.length > 160) {
    throw new Error(`Skill file path is too long: ${cleaned.slice(0, 64)}`);
  }
  const segments = cleaned.split("/");
  if (segments.length > 4) {
    throw new Error(`Skill file path is nested too deeply: ${cleaned}`);
  }
  for (const seg of segments) {
    if (
      !seg ||
      seg.length > 64 ||
      seg === "." ||
      seg === ".." ||
      seg.startsWith(".") ||
      isWindowsReservedSegment(seg)
    ) {
      throw new Error(`Invalid skill file path segment: ${cleaned}`);
    }
    if (!/^[A-Za-z0-9._-]+$/.test(seg) || seg.toLowerCase().endsWith(".tmp")) {
      throw new Error(`Unsupported characters or extension in skill file path: ${cleaned}`);
    }
  }
  if (segments.length === 1 && segments[0].toLowerCase() === "skill.md") {
    return "SKILL.md";
  }
  return segments.join("/");
}

export function validateProfileRelativePath(raw: string): string | null {
  const normalized = (raw || "").trim().replace(/\\/g, "/");
  if (normalized === "AGENTS.md") return "AGENTS.md";
  if (!normalized.startsWith("skills/")) return null;
  const rest = normalized.slice("skills/".length);
  const slashIdx = rest.indexOf("/");
  if (slashIdx <= 0) return null;
  const skillName = rest.slice(0, slashIdx);
  const subpath = rest.slice(slashIdx + 1);
  if (!subpath || !SKILL_NAME_RE.test(skillName) || isWindowsReservedSegment(skillName)) return null;
  try {
    const validSub = validateSkillSubpath(subpath);
    return `skills/${skillName}/${validSub}`;
  } catch {
    return null;
  }
}

export function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    if (trimmed.startsWith("\"") && trimmed.endsWith("\"")) {
      return trimmed
        .slice(1, -1)
        .replace(/\\n/g, "\n")
        .replace(/\\"/g, "\"")
        .replace(/\\\\/g, "\\");
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1).replace(/''/g, "'");
    }
  }
  return trimmed;
}

export function extractFrontmatterAndBody(content: string): {
  fields: Record<string, string>;
  body: string;
} {
  const fields = nullProtoRecord<string>();
  const match = content.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return { fields, body: content };
  }

  const yamlBlock = match[1];
  const body = content.slice(match[0].length);
  const lines = yamlBlock.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const keyMatch = lines[i].match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!keyMatch) continue;
    const key = keyMatch[1];
    const rest = keyMatch[2].trim();
    if (/^[|>][+-]?$/.test(rest)) {
      const folded = rest.startsWith(">");
      const blockLines: string[] = [];
      let baseIndent: number | null = null;
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1];
        if (nextLine.trim() === "") {
          blockLines.push("");
          i++;
          continue;
        }
        const indentMatch = nextLine.match(/^(\s+)/);
        if (!indentMatch) break;
        if (baseIndent === null) baseIndent = indentMatch[1].length;
        if (indentMatch[1].length < baseIndent) break;
        blockLines.push(nextLine.slice(baseIndent));
        i++;
      }
      fields[key] = folded
        ? blockLines.map(l => l.trim()).filter(Boolean).join(" ")
        : blockLines.join("\n").trim();
    } else {
      fields[key] = unquoteYamlScalar(rest);
    }
  }

  return { fields, body };
}

export function fallbackDescriptionFromBody(body: string): string {
  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed === "---") continue;
    return clipTextSafe(trimmed, 200);
  }
  return "";
}

export function isRemoteEntryNewer(
  local: ProfileManifestEntry | undefined,
  remote: ProfileManifestEntry
): boolean {
  return isRemoteManifestEntryNewer(local, remote);
}

export function resolveSafeProfilePath(profileDir: string, relativePath: string): string {
  const valid = validateProfileRelativePath(relativePath);
  if (!valid) {
    throw new Error(`Invalid profile relative path: ${relativePath}`);
  }
  const full = path.resolve(profileDir, ...valid.split("/"));
  const base = path.resolve(profileDir);
  if (full !== base && !full.startsWith(base + path.sep)) {
    throw new Error(`Path escapes profile directory: ${relativePath}`);
  }
  return full;
}

/** Detect full-path, file-vs-directory prefix, or directory-prefix case collisions across active entries. */
export function findProfileCaseCollision(
  entries: Record<string, ProfileManifestEntry>,
  relPath: string
): string | null {
  const lower = relPath.toLowerCase();
  const segs = relPath.split("/");
  for (const [key, entry] of Object.entries(entries)) {
    if (entry.deleted) continue;
    const keyLower = key.toLowerCase();
    if (key !== relPath && keyLower === lower) {
      return key;
    }
    if (keyLower.startsWith(lower + "/") || lower.startsWith(keyLower + "/")) {
      return key;
    }
    const keySegs = key.split("/");
    const sharedDirs = Math.min(segs.length - 1, keySegs.length - 1);
    for (let i = 0; i < sharedDirs; i++) {
      if (segs[i].toLowerCase() !== keySegs[i].toLowerCase()) break;
      if (segs[i] !== keySegs[i]) {
        return key;
      }
    }
  }
  return null;
}

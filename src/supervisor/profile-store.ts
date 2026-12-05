import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import type { URL } from "node:url";
import type {
  GlobalContextResult,
  GlobalPolicyWriteParams,
  GlobalPolicyWriteResult,
  GlobalSkillDeleteParams,
  GlobalSkillDeleteResult,
  GlobalSkillReadResult,
  GlobalSkillSummary,
  GlobalSkillWriteParams,
  GlobalSkillWriteResult,
  ProfileManifest,
  ProfileManifestEntry,
  ProfileSyncStatus
} from "../shared/profile-types.js";

export type ProfilePeerProvider = () => Promise<string[]>;

export interface ClusterProfileStoreOptions {
  rootDir: string;
  nodeName: string;
  profileDir?: string;
  resolvePeers?: ProfilePeerProvider;
  syncIntervalMs?: number;
  now?: () => number;
  log?: (level: "info" | "warn", message: string) => void;
}

const MANIFEST_FILENAME = ".profile-manifest.json";
const MAX_PROFILE_FILE_BYTES = 512 * 1024;
const DEFAULT_MAX_POLICY_BYTES = 32_768;
const MIN_POLICY_BYTES = 1024;
const MAX_POLICY_BYTES = 131_072;
const DEFAULT_MAX_SKILLS = 100;
const MAX_SKILLS_CAP = 200;
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function sha256Utf8(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

function truncateUtf8(content: string, maxBytes: number): { text: string; truncated: boolean } {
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
  if (!SKILL_NAME_RE.test(normalized)) {
    throw new Error(
      `Invalid skill name "${raw}". Use 1-64 lowercase letters, digits, hyphens, or underscores starting with a letter or digit.`
    );
  }
  return normalized;
}

export function validateSkillSubpath(raw?: string): string {
  const cleaned = (raw || "SKILL.md").trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleaned) return "SKILL.md";
  const segments = cleaned.split("/");
  if (segments.length > 4) {
    throw new Error(`Skill file path is nested too deeply: ${cleaned}`);
  }
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.startsWith(".")) {
      throw new Error(`Invalid skill file path segment: ${cleaned}`);
    }
    if (!/^[A-Za-z0-9._-]+$/.test(seg)) {
      throw new Error(`Unsupported characters in skill file path: ${cleaned}`);
    }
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
  if (!SKILL_NAME_RE.test(skillName)) return null;
  try {
    const validSub = validateSkillSubpath(subpath);
    return `skills/${skillName}/${validSub}`;
  } catch {
    return null;
  }
}

function unquoteYamlScalar(raw: string): string {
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

function extractFrontmatterAndBody(content: string): {
  fields: Record<string, string>;
  body: string;
} {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return { fields: {}, body: content };
  }

  const yamlBlock = match[1];
  const body = content.slice(match[0].length);
  const lines = yamlBlock.split(/\r?\n/);
  const fields: Record<string, string> = {};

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

function fallbackDescriptionFromBody(body: string): string {
  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed === "---") continue;
    return trimmed.length > 200 ? `${trimmed.slice(0, 197)}...` : trimmed;
  }
  return "";
}

function isRemoteEntryNewer(
  local: ProfileManifestEntry | undefined,
  remote: ProfileManifestEntry
): boolean {
  if (!local) return true;
  if (local.sha256 === remote.sha256 && Boolean(local.deleted) === Boolean(remote.deleted)) {
    return false;
  }
  if (remote.updatedAtMs !== local.updatedAtMs) {
    return remote.updatedAtMs > local.updatedAtMs;
  }
  if (remote.originNode !== local.originNode) {
    return remote.originNode > local.originNode;
  }
  if (remote.sha256 !== local.sha256) {
    return remote.sha256 > local.sha256;
  }
  return Boolean(remote.deleted) && !local.deleted;
}

function httpRequestBuffer(
  url: string,
  method: "GET" | "POST",
  timeoutMs = 2_500
): Promise<{ status: number; body: Buffer } | null> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (value: { status: number; body: Buffer } | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const req = http.request(url, { method, timeout: timeoutMs }, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", chunk => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.length;
        if (size <= MAX_PROFILE_FILE_BYTES + 64 * 1024) {
          chunks.push(buf);
        }
      });
      res.on("end", () => {
        if (size > MAX_PROFILE_FILE_BYTES + 64 * 1024) {
          finish(null);
          return;
        }
        finish({ status: res.statusCode || 0, body: Buffer.concat(chunks) });
      });
    });

    req.on("timeout", () => {
      req.destroy();
      finish(null);
    });
    req.on("error", () => finish(null));
    req.end();
  });
}

async function atomicWriteUtf8(targetPath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tempPath, content, "utf8");
  await fs.rename(tempPath, targetPath);
}

async function safeUnlink(targetPath: string): Promise<void> {
  try {
    await fs.unlink(targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw error;
  }
}

async function pruneEmptyDirs(dir: string, stopAt: string): Promise<void> {
  let current = path.resolve(dir);
  const boundary = path.resolve(stopAt);
  while (current !== boundary && current.startsWith(boundary)) {
    try {
      const entries = await fs.readdir(current);
      if (entries.length > 0) break;
      await fs.rmdir(current);
    } catch {
      break;
    }
    current = path.dirname(current);
  }
}

export class ClusterProfileStore {
  readonly profileDir: string;
  readonly nodeName: string;
  private readonly resolvePeers?: ProfilePeerProvider;
  private readonly syncIntervalMs: number;
  private readonly now: () => number;
  private readonly log: (level: "info" | "warn", message: string) => void;

  private manifest: ProfileManifest;
  private initialized = false;
  private syncTimer: NodeJS.Timeout | undefined;
  private syncInFlight: Promise<{ peersReached: number; applied: number }> | undefined;
  private syncPending = false;
  private lastSyncAt: string | null = null;
  private lastSyncPeersReached = 0;
  private lastSyncApplied = 0;
  private lastSyncError: string | null = null;

  constructor(options: ClusterProfileStoreOptions) {
    this.nodeName = options.nodeName;
    this.profileDir = path.resolve(
      options.profileDir || path.join(options.rootDir, "data", "profile")
    );
    this.resolvePeers = options.resolvePeers;
    this.syncIntervalMs = Math.max(5_000, options.syncIntervalMs ?? 30_000);
    this.now = options.now ?? (() => Date.now());
    this.log =
      options.log ??
      ((level, message) => {
        if (level === "warn") console.warn(message);
        else console.log(message);
      });
    this.manifest = {
      version: 1,
      nodeName: this.nodeName,
      updatedAtMs: 0,
      entries: {}
    };
  }

  private manifestPath(): string {
    return path.join(this.profileDir, MANIFEST_FILENAME);
  }

  private resolveSafePath(relativePath: string): string {
    const valid = validateProfileRelativePath(relativePath);
    if (!valid) {
      throw new Error(`Invalid profile relative path: ${relativePath}`);
    }
    const full = path.resolve(this.profileDir, ...valid.split("/"));
    const base = path.resolve(this.profileDir);
    if (full !== base && !full.startsWith(base + path.sep)) {
      throw new Error(`Path escapes profile directory: ${relativePath}`);
    }
    return full;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    await fs.mkdir(this.profileDir, { recursive: true });
    try {
      const raw = await fs.readFile(this.manifestPath(), "utf8");
      const parsed = JSON.parse(raw) as Partial<ProfileManifest>;
      if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === "object") {
        const cleanEntries: Record<string, ProfileManifestEntry> = {};
        for (const [key, entry] of Object.entries(parsed.entries)) {
          const validKey = validateProfileRelativePath(key);
          if (!validKey || !entry || typeof entry !== "object") continue;
          cleanEntries[validKey] = {
            relativePath: validKey,
            sha256: typeof entry.sha256 === "string" ? entry.sha256 : "",
            bytes: typeof entry.bytes === "number" ? entry.bytes : 0,
            updatedAtMs: typeof entry.updatedAtMs === "number" ? entry.updatedAtMs : 0,
            originNode: typeof entry.originNode === "string" ? entry.originNode : this.nodeName,
            ...(entry.deleted ? { deleted: true } : {})
          };
        }
        this.manifest = {
          version: 1,
          nodeName: this.nodeName,
          updatedAtMs: typeof parsed.updatedAtMs === "number" ? parsed.updatedAtMs : 0,
          entries: cleanEntries
        };
      }
    } catch {
      // Fresh profile directory or unreadable manifest: rebuild from disk
    }
    this.initialized = true;
    await this.reconcileLocalDisk();
  }

  start(): void {
    void this.initialize().then(() => this.syncWithPeers());
    if (this.syncTimer) return;
    this.syncTimer = setInterval(() => {
      void this.syncWithPeers();
    }, this.syncIntervalMs);
    this.syncTimer.unref();
  }

  stop(): void {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = undefined;
    }
  }

  private async saveManifest(): Promise<void> {
    this.manifest.nodeName = this.nodeName;
    await atomicWriteUtf8(this.manifestPath(), JSON.stringify(this.manifest, null, 2) + "\n");
  }

  private async scanDiskFiles(): Promise<Map<string, { content: string; sha256: string; bytes: number; mtimeMs: number }>> {
    const found = new Map<string, { content: string; sha256: string; bytes: number; mtimeMs: number }>();

    const inspectFile = async (relPath: string, absPath: string) => {
      try {
        const stat = await fs.stat(absPath);
        if (!stat.isFile() || stat.size > MAX_PROFILE_FILE_BYTES) return;
        const content = await fs.readFile(absPath, "utf8");
        const bytes = Buffer.byteLength(content, "utf8");
        if (bytes > MAX_PROFILE_FILE_BYTES) return;
        found.set(relPath, {
          content,
          sha256: sha256Utf8(content),
          bytes,
          mtimeMs: Math.round(stat.mtimeMs)
        });
      } catch {
        // Ignore transient or unreadable files
      }
    };

    await inspectFile("AGENTS.md", path.join(this.profileDir, "AGENTS.md"));

    const skillsRoot = path.join(this.profileDir, "skills");
    const walkSkills = async (dir: string, relPrefix: string, depth: number): Promise<void> => {
      if (depth > 5) return;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const abs = path.join(dir, entry.name);
        const rel = `${relPrefix}/${entry.name}`;
        if (entry.isDirectory()) {
          await walkSkills(abs, rel, depth + 1);
        } else if (entry.isFile()) {
          const valid = validateProfileRelativePath(rel);
          if (valid) {
            await inspectFile(valid, abs);
          }
        }
      }
    };

    await walkSkills(skillsRoot, "skills", 1);
    return found;
  }

  async reconcileLocalDisk(): Promise<boolean> {
    if (!this.initialized) await this.initialize();
    const onDisk = await this.scanDiskFiles();
    let changed = false;
    const nowMs = this.now();

    for (const [relPath, file] of onDisk.entries()) {
      const existing = this.manifest.entries[relPath];
      if (!existing || existing.deleted || existing.sha256 !== file.sha256) {
        const updatedAtMs = Math.max(nowMs, file.mtimeMs, (existing?.updatedAtMs ?? 0) + 1);
        this.manifest.entries[relPath] = {
          relativePath: relPath,
          sha256: file.sha256,
          bytes: file.bytes,
          updatedAtMs,
          originNode: this.nodeName
        };
        this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, updatedAtMs);
        changed = true;
      }
    }

    for (const [relPath, existing] of Object.entries(this.manifest.entries)) {
      if (!existing.deleted && !onDisk.has(relPath)) {
        const updatedAtMs = Math.max(nowMs, existing.updatedAtMs + 1);
        this.manifest.entries[relPath] = {
          relativePath: relPath,
          sha256: "",
          bytes: 0,
          updatedAtMs,
          originNode: this.nodeName,
          deleted: true
        };
        this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, updatedAtMs);
        changed = true;
      }
    }

    if (changed) {
      await this.saveManifest();
    }
    return changed;
  }

  async getManifest(): Promise<ProfileManifest> {
    await this.reconcileLocalDisk();
    return {
      version: 1,
      nodeName: this.nodeName,
      updatedAtMs: this.manifest.updatedAtMs,
      entries: { ...this.manifest.entries }
    };
  }

  async notifyPeers(): Promise<number> {
    if (!this.resolvePeers) return 0;
    let peers: string[];
    try {
      peers = await this.resolvePeers();
    } catch {
      return 0;
    }
    if (!peers.length) return 0;

    const results = await Promise.all(
      peers.map(async base => {
        const res = await httpRequestBuffer(
          base.replace(/\/$/, "") + "/internal/profile/notify",
          "POST",
          2_000
        );
        return res !== null && res.status >= 200 && res.status < 300;
      })
    );
    return results.filter(Boolean).length;
  }

  async syncWithPeers(): Promise<{ peersReached: number; applied: number }> {
    if (this.syncInFlight) {
      this.syncPending = true;
      await this.syncInFlight;
      if (this.syncInFlight) return this.syncInFlight;
    }

    this.syncPending = false;
    this.syncInFlight = (async () => {
      let totalPeersReached = 0;
      let totalApplied = 0;

      do {
        this.syncPending = false;
        const pass = await this.syncWithPeersOnce();
        totalPeersReached = Math.max(totalPeersReached, pass.peersReached);
        totalApplied += pass.applied;
      } while (this.syncPending);

      return { peersReached: totalPeersReached, applied: totalApplied };
    })().finally(() => {
      this.syncInFlight = undefined;
    });

    return this.syncInFlight;
  }

  private async syncWithPeersOnce(): Promise<{ peersReached: number; applied: number }> {
      await this.reconcileLocalDisk();
      if (!this.resolvePeers) {
        return { peersReached: 0, applied: 0 };
      }

      let peers: string[];
      try {
        peers = await this.resolvePeers();
      } catch (error) {
        this.lastSyncError = error instanceof Error ? error.message : String(error);
        return { peersReached: 0, applied: 0 };
      }

      let peersReached = 0;
      let applied = 0;
      let manifestDirty = false;

      for (const base of peers) {
        const cleanBase = base.replace(/\/$/, "");
        const res = await httpRequestBuffer(`${cleanBase}/internal/profile/manifest`, "GET", 2_500);
        if (!res || res.status !== 200) continue;

        let remote: ProfileManifest;
        try {
          remote = JSON.parse(res.body.toString("utf8")) as ProfileManifest;
        } catch {
          continue;
        }
        if (!remote || remote.version !== 1 || !remote.entries) continue;
        peersReached += 1;

        for (const [rawKey, remoteEntry] of Object.entries(remote.entries)) {
          const relPath = validateProfileRelativePath(rawKey);
          if (!relPath || !remoteEntry || typeof remoteEntry.updatedAtMs !== "number") continue;

          const normalizedRemote: ProfileManifestEntry = {
            relativePath: relPath,
            sha256: typeof remoteEntry.sha256 === "string" ? remoteEntry.sha256 : "",
            bytes: typeof remoteEntry.bytes === "number" ? remoteEntry.bytes : 0,
            updatedAtMs: remoteEntry.updatedAtMs,
            originNode: typeof remoteEntry.originNode === "string" ? remoteEntry.originNode : remote.nodeName || "peer",
            ...(remoteEntry.deleted ? { deleted: true } : {})
          };

          const localEntry = this.manifest.entries[relPath];
          if (!isRemoteEntryNewer(localEntry, normalizedRemote)) continue;

          const absPath = this.resolveSafePath(relPath);
          if (normalizedRemote.deleted) {
            await safeUnlink(absPath);
            await pruneEmptyDirs(path.dirname(absPath), this.profileDir);
            this.manifest.entries[relPath] = normalizedRemote;
            this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, normalizedRemote.updatedAtMs);
            manifestDirty = true;
            applied += 1;
            continue;
          }

          const fileRes = await httpRequestBuffer(
            `${cleanBase}/internal/profile/file?path=${encodeURIComponent(relPath)}`,
            "GET",
            3_000
          );
          if (!fileRes || fileRes.status !== 200) continue;
          const content = fileRes.body.toString("utf8");
          const actualSha = sha256Utf8(content);
          if (normalizedRemote.sha256 && actualSha !== normalizedRemote.sha256) {
            this.log("warn", `[profile-sync] sha256 mismatch for ${relPath} from ${cleanBase}; skipping`);
            continue;
          }

          await atomicWriteUtf8(absPath, content);
          this.manifest.entries[relPath] = {
            ...normalizedRemote,
            sha256: actualSha,
            bytes: Buffer.byteLength(content, "utf8")
          };
          this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, normalizedRemote.updatedAtMs);
          manifestDirty = true;
          applied += 1;
        }
      }

      if (manifestDirty) {
        await this.saveManifest();
        this.log("info", `[profile-sync] applied ${applied} profile update(s) from ${peersReached} peer(s)`);
      }

      this.lastSyncAt = new Date(this.now()).toISOString();
      this.lastSyncPeersReached = peersReached;
      this.lastSyncApplied = applied;
      this.lastSyncError = null;
      return { peersReached, applied };
  }

  status(): ProfileSyncStatus {
    const activeEntries = Object.values(this.manifest.entries).filter(e => !e.deleted);
    const skillNames = new Set<string>();
    let policyExists = false;
    for (const entry of activeEntries) {
      if (entry.relativePath === "AGENTS.md") {
        policyExists = true;
      } else if (entry.relativePath.startsWith("skills/")) {
        const name = entry.relativePath.split("/")[1];
        if (name) skillNames.add(name);
      }
    }
    return {
      nodeName: this.nodeName,
      profileDir: this.profileDir,
      policyExists,
      skillCount: skillNames.size,
      entryCount: activeEntries.length,
      lastSyncAt: this.lastSyncAt,
      lastSyncPeersReached: this.lastSyncPeersReached,
      lastSyncApplied: this.lastSyncApplied,
      lastSyncError: this.lastSyncError
    };
  }

  async getGlobalContext(options?: {
    maxPolicyBytes?: number;
    maxSkills?: number;
  }): Promise<GlobalContextResult> {
    await this.reconcileLocalDisk();
    const maxPolicyBytes = clampInt(
      options?.maxPolicyBytes,
      DEFAULT_MAX_POLICY_BYTES,
      MIN_POLICY_BYTES,
      MAX_POLICY_BYTES
    );
    const maxSkills = clampInt(options?.maxSkills, DEFAULT_MAX_SKILLS, 1, MAX_SKILLS_CAP);

    const policyEntry = this.manifest.entries["AGENTS.md"];
    let policyContent = "";
    let policyExists = false;
    let policySha = "";
    let policyBytes = 0;
    let policyTruncated = false;
    let policyUpdatedAtMs: number | null = null;

    if (policyEntry && !policyEntry.deleted) {
      try {
        const raw = await fs.readFile(this.resolveSafePath("AGENTS.md"), "utf8");
        const truncated = truncateUtf8(raw, maxPolicyBytes);
        policyExists = true;
        policyContent = truncated.text;
        policyTruncated = truncated.truncated;
        policySha = policyEntry.sha256;
        policyBytes = policyEntry.bytes;
        policyUpdatedAtMs = policyEntry.updatedAtMs;
      } catch {
        policyExists = false;
      }
    }

    const skillFilesMap = new Map<string, string[]>();
    for (const entry of Object.values(this.manifest.entries)) {
      if (entry.deleted || !entry.relativePath.startsWith("skills/")) continue;
      const parts = entry.relativePath.split("/");
      const skillName = parts[1];
      const subFile = parts.slice(2).join("/");
      if (!skillName || !subFile) continue;
      const list = skillFilesMap.get(skillName) || [];
      list.push(subFile);
      skillFilesMap.set(skillName, list);
    }

    const sortedSkillNames = [...skillFilesMap.keys()].sort();
    const skills: GlobalSkillSummary[] = [];
    let skillsTruncated = false;

    for (const skillName of sortedSkillNames) {
      if (skills.length >= maxSkills) {
        skillsTruncated = true;
        break;
      }
      const files = (skillFilesMap.get(skillName) || []).sort();
      const skillMdRel = `skills/${skillName}/SKILL.md`;
      const skillMdEntry = this.manifest.entries[skillMdRel];
      let displayName = skillName;
      let description = "";
      let sha256 = skillMdEntry?.sha256 || "";
      let updatedAtMs = skillMdEntry?.updatedAtMs || 0;

      if (skillMdEntry && !skillMdEntry.deleted) {
        try {
          const raw = await fs.readFile(this.resolveSafePath(skillMdRel), "utf8");
          const { fields, body } = extractFrontmatterAndBody(raw);
          if (fields.name) displayName = fields.name;
          description = fields.description || fallbackDescriptionFromBody(body);
        } catch {
          description = "";
        }
      }

      skills.push({
        name: displayName,
        description,
        relativePath: skillMdRel,
        sha256,
        updatedAtMs,
        files
      });
    }

    return {
      scope: "global",
      nodeName: this.nodeName,
      profileDir: this.profileDir,
      policy: {
        exists: policyExists,
        relativePath: "AGENTS.md",
        content: policyContent,
        sha256: policySha,
        bytes: policyBytes,
        truncated: policyTruncated,
        updatedAtMs: policyUpdatedAtMs
      },
      skills,
      skillsTruncated,
      sync: this.status(),
      guidance:
        "Follow global Nomsod AGENTS.md rules across all tasks. When working inside a project, project-level AGENTS.md overrides global rules on conflict. Global skills above are index-only; call read_global_skill for relevant skills before acting."
    };
  }

  async readGlobalSkill(name: string, file?: string): Promise<GlobalSkillReadResult> {
    await this.reconcileLocalDisk();
    const skillName = validateSkillName(name);
    const subFile = validateSkillSubpath(file);
    const relPath = `skills/${skillName}/${subFile}`;
    const entry = this.manifest.entries[relPath];
    if (!entry || entry.deleted) {
      throw new Error(`Global skill file not found: ${relPath}`);
    }

    const content = await fs.readFile(this.resolveSafePath(relPath), "utf8");
    const files = Object.values(this.manifest.entries)
      .filter(e => !e.deleted && e.relativePath.startsWith(`skills/${skillName}/`))
      .map(e => e.relativePath.slice(`skills/${skillName}/`.length))
      .sort();

    return {
      name: skillName,
      file: subFile,
      relativePath: relPath,
      content,
      sha256: sha256Utf8(content),
      bytes: Buffer.byteLength(content, "utf8"),
      updatedAtMs: entry.updatedAtMs,
      files
    };
  }

  async saveGlobalPolicy(params: GlobalPolicyWriteParams): Promise<GlobalPolicyWriteResult> {
    await this.reconcileLocalDisk();
    const content = params.content;
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > MAX_PROFILE_FILE_BYTES) {
      throw new Error(`Global AGENTS.md exceeds maximum size of ${MAX_PROFILE_FILE_BYTES} bytes.`);
    }

    const existing = this.manifest.entries["AGENTS.md"];
    if (params.expectedSha256 !== undefined) {
      const currentSha = existing && !existing.deleted ? existing.sha256 : "";
      if (params.expectedSha256 !== currentSha) {
        throw new Error(
          `SHA-256 mismatch for global AGENTS.md: expected ${params.expectedSha256}, actual ${currentSha || "(none)"}. Re-read with get_global_context first.`
        );
      }
    }

    const sha256 = sha256Utf8(content);
    const updatedAtMs = Math.max(this.now(), (existing?.updatedAtMs ?? 0) + 1);
    await atomicWriteUtf8(this.resolveSafePath("AGENTS.md"), content);
    this.manifest.entries["AGENTS.md"] = {
      relativePath: "AGENTS.md",
      sha256,
      bytes,
      updatedAtMs,
      originNode: this.nodeName
    };
    this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, updatedAtMs);
    await this.saveManifest();

    const syncedPeers = await this.notifyPeers();
    return {
      ok: true,
      relativePath: "AGENTS.md",
      sha256,
      bytes,
      updatedAtMs,
      syncedPeers
    };
  }

  async saveGlobalSkill(params: GlobalSkillWriteParams): Promise<GlobalSkillWriteResult> {
    await this.reconcileLocalDisk();
    const skillName = validateSkillName(params.name);
    const subFile = validateSkillSubpath(params.file);
    const relPath = `skills/${skillName}/${subFile}`;
    const content = params.content;
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > MAX_PROFILE_FILE_BYTES) {
      throw new Error(`Skill file exceeds maximum size of ${MAX_PROFILE_FILE_BYTES} bytes.`);
    }

    const existing = this.manifest.entries[relPath];
    if (params.expectedSha256 !== undefined) {
      const currentSha = existing && !existing.deleted ? existing.sha256 : "";
      if (params.expectedSha256 !== currentSha) {
        throw new Error(
          `SHA-256 mismatch for ${relPath}: expected ${params.expectedSha256}, actual ${currentSha || "(none)"}. Re-read with read_global_skill first.`
        );
      }
    }

    const sha256 = sha256Utf8(content);
    const updatedAtMs = Math.max(this.now(), (existing?.updatedAtMs ?? 0) + 1);
    await atomicWriteUtf8(this.resolveSafePath(relPath), content);
    this.manifest.entries[relPath] = {
      relativePath: relPath,
      sha256,
      bytes,
      updatedAtMs,
      originNode: this.nodeName
    };
    this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, updatedAtMs);
    await this.saveManifest();

    const syncedPeers = await this.notifyPeers();
    return {
      ok: true,
      name: skillName,
      file: subFile,
      relativePath: relPath,
      sha256,
      bytes,
      updatedAtMs,
      syncedPeers
    };
  }

  async deleteGlobalSkill(params: GlobalSkillDeleteParams): Promise<GlobalSkillDeleteResult> {
    await this.reconcileLocalDisk();
    const skillName = validateSkillName(params.name);
    const targets: string[] = [];

    if (params.file) {
      const subFile = validateSkillSubpath(params.file);
      const relPath = `skills/${skillName}/${subFile}`;
      if (this.manifest.entries[relPath] && !this.manifest.entries[relPath].deleted) {
        targets.push(relPath);
      }
    } else {
      const prefix = `skills/${skillName}/`;
      for (const entry of Object.values(this.manifest.entries)) {
        if (!entry.deleted && entry.relativePath.startsWith(prefix)) {
          targets.push(entry.relativePath);
        }
      }
    }

    if (targets.length === 0) {
      throw new Error(
        params.file
          ? `Global skill file not found: skills/${skillName}/${params.file}`
          : `Global skill not found: ${skillName}`
      );
    }

    const nowMs = this.now();
    let maxTs = nowMs;
    for (const relPath of targets) {
      const existing = this.manifest.entries[relPath];
      const absPath = this.resolveSafePath(relPath);
      await safeUnlink(absPath);
      await pruneEmptyDirs(path.dirname(absPath), this.profileDir);
      const updatedAtMs = Math.max(nowMs, (existing?.updatedAtMs ?? 0) + 1);
      maxTs = Math.max(maxTs, updatedAtMs);
      this.manifest.entries[relPath] = {
        relativePath: relPath,
        sha256: "",
        bytes: 0,
        updatedAtMs,
        originNode: this.nodeName,
        deleted: true
      };
    }

    this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, maxTs);
    await this.saveManifest();

    const syncedPeers = await this.notifyPeers();
    return {
      ok: true,
      name: skillName,
      deletedPaths: targets.sort(),
      updatedAtMs: maxTs,
      syncedPeers
    };
  }

  async servePeerHttp(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (req.method === "GET" && url.pathname === "/internal/profile/manifest") {
      const manifest = await this.getManifest();
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store"
      });
      res.end(JSON.stringify(manifest));
      return true;
    }

    if (req.method === "GET" && url.pathname === "/internal/profile/file") {
      const rawPath = url.searchParams.get("path") || "";
      const relPath = validateProfileRelativePath(rawPath);
      if (!relPath) {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "invalid_profile_path" }));
        return true;
      }
      await this.reconcileLocalDisk();
      const entry = this.manifest.entries[relPath];
      if (!entry || entry.deleted) {
        res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "not_found" }));
        return true;
      }
      try {
        const content = await fs.readFile(this.resolveSafePath(relPath), "utf8");
        res.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
          "x-nomsod-sha256": entry.sha256
        });
        res.end(content);
      } catch {
        res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "not_found" }));
      }
      return true;
    }

    if (req.method === "POST" && url.pathname === "/internal/profile/notify") {
      void this.syncWithPeers();
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store"
      });
      res.end(JSON.stringify({ ok: true }));
      return true;
    }

    return false;
  }
}

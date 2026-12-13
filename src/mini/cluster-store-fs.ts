import { randomBytes } from "node:crypto";
import { constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";
import { redactMiniValue } from "./audit-log.js";
import { isAllowedMiniUpstreamTransport } from "./mini-policy.js";
import { assertNoSymlinkEscape, resolveContainedTenantPath } from "./storage-quota.js";
import { getErrCode } from "./tenant-registry-store.js";

const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_READ_BYTES = 1_048_576;
const NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function isSafeId(id: string): boolean {
  return SAFE_ID_RE.test(id) && id !== "." && id !== ".." && !id.includes("..");
}

async function readContainedUtf8(
  tenantsRoot: string,
  clusterId: string,
  relativePath: string,
  maxBytes = MAX_READ_BYTES
): Promise<string | null> {
  const fullPath = resolveContainedTenantPath(tenantsRoot, clusterId, relativePath);
  await assertNoSymlinkEscape(tenantsRoot, fullPath);
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(fullPath, fsConstants.O_RDONLY | NOFOLLOW_FLAG);
  } catch (err) {
    const code = getErrCode(err);
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    const bytesToRead = Math.min(stat.size, maxBytes + 1);
    const buf = Buffer.alloc(bytesToRead);
    const { bytesRead } = await handle.read(buf, 0, bytesToRead, 0);
    if (bytesRead > maxBytes) {
      throw new Error("file_too_large");
    }
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

async function writeContainedJsonAtomic(
  tenantsRoot: string,
  clusterId: string,
  relativePath: string,
  value: unknown
): Promise<void> {
  const fullPath = resolveContainedTenantPath(tenantsRoot, clusterId, relativePath);
  await assertNoSymlinkEscape(tenantsRoot, fullPath);
  await fs.mkdir(path.dirname(fullPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${fullPath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  await fs.writeFile(tmpPath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600
  });
  await fs.rename(tmpPath, fullPath);
}

async function listContainedDir(
  tenantsRoot: string,
  clusterId: string,
  relativeDir: string
): Promise<string[]> {
  const dirPath = resolveContainedTenantPath(tenantsRoot, clusterId, relativeDir);
  await assertNoSymlinkEscape(tenantsRoot, dirPath);
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    return entries
      .filter(entry => !entry.isSymbolicLink())
      .map(entry => entry.name)
      .sort();
  } catch (err) {
    const code = getErrCode(err);
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw err;
  }
}

async function readJsonDir(
  tenantsRoot: string,
  clusterId: string,
  candidateDirs: readonly string[]
): Promise<Array<{ dir: string; file: string; data: Record<string, unknown> }>> {
  const results: Array<{ dir: string; file: string; data: Record<string, unknown> }> = [];
  for (const dir of candidateDirs) {
    const names = await listContainedDir(tenantsRoot, clusterId, dir);
    for (const file of names) {
      if (file.startsWith(".") || !file.endsWith(".json")) continue;
      try {
        const raw = await readContainedUtf8(tenantsRoot, clusterId, path.join(dir, file));
        if (!raw) continue;
        const parsed: unknown = JSON.parse(raw);
        if (isRecord(parsed)) {
          results.push({ dir, file, data: parsed });
        }
      } catch {
        // Skip unreadable or malformed tenant entry during bounded listing.
      }
    }
    if (results.length > 0) break;
  }
  return results;
}

export interface MiniSessionSummary {
  sessionId: string;
  title: string;
  status: string;
  summaryPreview: string;
  matchSnippet?: string;
  originNode: string;
  checkpointCount: number;
  updatedAtMs: number;
  staleDays?: number;
  tags: string[];
}

export async function listTenantSessions(
  tenantsRoot: string,
  clusterId: string,
  query: string,
  nowMs: number
): Promise<{ total: number; active: number; items: MiniSessionSummary[] }> {
  const entries = await readJsonDir(tenantsRoot, clusterId, ["sessions"]);
  const q = query.trim().toLowerCase();
  let active = 0;
  const items: MiniSessionSummary[] = [];
  for (const { file, data } of entries) {
    const sessionId = asString(data.sessionId, file.slice(0, -5));
    const status = asString(data.status, "active");
    if (status === "active") active += 1;
    const title = asString(data.title, sessionId);
    const summary = asString(data.summary ?? data.rollingSummary ?? data.summaryPreview, "");
    const tags = asStringArray(data.tags);
    const checkpoints = Array.isArray(data.checkpoints) ? data.checkpoints : [];
    const updatedAtMs = asNumber(data.updatedAtMs, asNumber(data.createdAtMs, 0));
    const staleDays =
      status === "active" && updatedAtMs > 0
        ? Math.max(0, Math.floor((nowMs - updatedAtMs) / 86_400_000))
        : 0;
    const hay = `${sessionId} ${title} ${summary} ${tags.join(" ")}`.toLowerCase();
    if (q && !hay.includes(q)) continue;
    items.push({
      sessionId,
      title,
      status,
      summaryPreview: summary.slice(0, 240),
      originNode: asString(data.originNode, "mini"),
      checkpointCount: checkpoints.length || asNumber(data.checkpointCount, 0),
      updatedAtMs,
      ...(staleDays >= 7 ? { staleDays } : {}),
      tags
    });
  }
  items.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  return { total: entries.length, active, items };
}

export async function getTenantSession(
  tenantsRoot: string,
  clusterId: string,
  sessionId: string
): Promise<Record<string, unknown> | null> {
  if (!isSafeId(sessionId)) return null;
  const raw = await readContainedUtf8(tenantsRoot, clusterId, path.join("sessions", `${sessionId}.json`));
  if (!raw) return null;
  const parsed: unknown = JSON.parse(raw);
  return isRecord(parsed) ? (redactMiniValue(parsed) as Record<string, unknown>) : null;
}

export async function setTenantSessionStatus(
  tenantsRoot: string,
  clusterId: string,
  sessionId: string,
  status: "active" | "done",
  nowMs: number
): Promise<Record<string, unknown> | null> {
  if (!isSafeId(sessionId)) return null;
  const rel = path.join("sessions", `${sessionId}.json`);
  const raw = await readContainedUtf8(tenantsRoot, clusterId, rel);
  if (!raw) return null;
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) return null;
  const updated: Record<string, unknown> = {
    ...parsed,
    sessionId: asString(parsed.sessionId, sessionId),
    status,
    updatedAtMs: nowMs
  };
  await writeContainedJsonAtomic(tenantsRoot, clusterId, rel, updated);
  return redactMiniValue(updated) as Record<string, unknown>;
}

export interface MiniMemorySummary {
  memoryId: string;
  title: string;
  category: string;
  revision: string;
  preview: string;
  originNode: string;
  historyCount: number;
  updatedAtMs: number;
  tags: string[];
}

export async function listTenantMemories(
  tenantsRoot: string,
  clusterId: string,
  query: string
): Promise<{ total: number; items: MiniMemorySummary[] }> {
  const entries = await readJsonDir(tenantsRoot, clusterId, ["memories"]);
  const q = query.trim().toLowerCase();
  const items: MiniMemorySummary[] = [];
  for (const { file, data } of entries) {
    const memoryId = asString(data.memoryId, file.slice(0, -5));
    const title = asString(data.title, memoryId);
    const content = asString(data.content ?? data.preview, "");
    const category = asString(data.category, "general");
    const tags = asStringArray(data.tags);
    const history = Array.isArray(data.history) ? data.history : [];
    const updatedAtMs = asNumber(data.updatedAtMs, asNumber(data.createdAtMs, 0));
    const hay = `${memoryId} ${title} ${category} ${content} ${tags.join(" ")}`.toLowerCase();
    if (q && !hay.includes(q)) continue;
    items.push({
      memoryId,
      title,
      category,
      revision: asString(data.revision, String(data.revision ?? "1.0")),
      preview: content.slice(0, 240),
      originNode: asString(data.originNode, "mini"),
      historyCount: history.length || asNumber(data.historyCount, 0),
      updatedAtMs,
      tags
    });
  }
  items.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  return { total: entries.length, items };
}

export async function getTenantMemory(
  tenantsRoot: string,
  clusterId: string,
  memoryId: string
): Promise<Record<string, unknown> | null> {
  if (!isSafeId(memoryId)) return null;
  const raw = await readContainedUtf8(tenantsRoot, clusterId, path.join("memories", `${memoryId}.json`));
  if (!raw) return null;
  const parsed: unknown = JSON.parse(raw);
  return isRecord(parsed) ? (redactMiniValue(parsed) as Record<string, unknown>) : null;
}

export async function getTenantPolicy(
  tenantsRoot: string,
  clusterId: string
): Promise<{ exists: boolean; content: string; fileName: string }> {
  for (const rel of [path.join("profile", "AGENTS.md"), "AGENTS.md"]) {
    const content = await readContainedUtf8(tenantsRoot, clusterId, rel);
    if (content !== null) {
      return { exists: true, content, fileName: "AGENTS.md" };
    }
  }
  return { exists: false, content: "", fileName: "AGENTS.md" };
}

export interface MiniSkillSummary {
  name: string;
  description: string;
  files: string[];
}

export async function listTenantSkills(
  tenantsRoot: string,
  clusterId: string
): Promise<MiniSkillSummary[]> {
  for (const baseDir of [path.join("profile", "skills"), "skills"]) {
    const names = await listContainedDir(tenantsRoot, clusterId, baseDir);
    if (names.length === 0) continue;
    const skills: MiniSkillSummary[] = [];
    for (const name of names) {
      if (!isSafeId(name)) continue;
      const skillRelDir = path.join(baseDir, name);
      const files = await listContainedDir(tenantsRoot, clusterId, skillRelDir);
      if (files.length === 0) continue;
      let description = "";
      if (files.includes("SKILL.md")) {
        const md = await readContainedUtf8(tenantsRoot, clusterId, path.join(skillRelDir, "SKILL.md"), 16_384);
        const match = md?.match(/^\s*description\s*:\s*(.+)$/m);
        if (match && match[1]) description = match[1].trim().replace(/^["']|["']$/g, "");
      }
      skills.push({ name, description, files });
    }
    if (skills.length > 0) return skills;
  }
  return [];
}

export async function getTenantSkill(
  tenantsRoot: string,
  clusterId: string,
  name: string,
  requestedFile?: string
): Promise<{ name: string; file: string; files: string[]; content: string } | null> {
  if (!isSafeId(name)) return null;
  const targetFile = requestedFile && requestedFile.trim() ? requestedFile.trim() : "SKILL.md";
  if (!isSafeId(targetFile)) return null;
  for (const baseDir of [path.join("profile", "skills"), "skills"]) {
    const skillRelDir = path.join(baseDir, name);
    const files = await listContainedDir(tenantsRoot, clusterId, skillRelDir);
    if (files.length === 0) continue;
    const chosen = files.includes(targetFile) ? targetFile : files[0]!;
    const content = await readContainedUtf8(tenantsRoot, clusterId, path.join(skillRelDir, chosen));
    if (content !== null) {
      return { name, file: chosen, files, content };
    }
  }
  return null;
}

export async function listTenantUpstreams(
  tenantsRoot: string,
  clusterId: string
): Promise<Array<Record<string, unknown>>> {
  const entries = await readJsonDir(tenantsRoot, clusterId, ["upstreams", "upstream-mcp"]);
  const out: Array<Record<string, unknown>> = [];
  for (const { file, data } of entries) {
    const transport = asString(data.transport, "");
    const normalizedTransport = transport === "http" ? "streamable-http" : transport;
    const url = asString(data.url, "");
    if (!isAllowedMiniUpstreamTransport(normalizedTransport, url).allowed) continue;
    const scrubbed = redactMiniValue(data) as Record<string, unknown>;
    out.push({
      ...scrubbed,
      id: asString(data.id, file.slice(0, -5)),
      name: asString(data.name, asString(data.id, file.slice(0, -5))),
      transport,
      url,
      enabled: Boolean(data.enabled)
    });
  }
  return out;
}

export async function toggleTenantUpstream(
  tenantsRoot: string,
  clusterId: string,
  id: string,
  enabled: boolean,
  nowMs: number
): Promise<Record<string, unknown> | null> {
  if (!isSafeId(id)) return null;
  for (const dir of ["upstreams", "upstream-mcp"]) {
    const rel = path.join(dir, `${id}.json`);
    const raw = await readContainedUtf8(tenantsRoot, clusterId, rel);
    if (!raw) continue;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) continue;
    const rawTransport = asString(parsed.transport, "");
    const normalizedTransport = rawTransport === "http" ? "streamable-http" : rawTransport;
    if (!isAllowedMiniUpstreamTransport(normalizedTransport, asString(parsed.url, "")).allowed) {
      return null;
    }
    const updated: Record<string, unknown> = { ...parsed, enabled, updatedAtMs: nowMs };
    await writeContainedJsonAtomic(tenantsRoot, clusterId, rel, updated);
    return redactMiniValue(updated) as Record<string, unknown>;
  }
  return null;
}

export async function listTenantRelays(
  tenantsRoot: string,
  clusterId: string
): Promise<Array<Record<string, unknown>>> {
  const entries = await readJsonDir(tenantsRoot, clusterId, ["relays"]);
  return entries.map(({ file, data }) => {
    const scrubbed = redactMiniValue(data) as Record<string, unknown>;
    return {
      ...scrubbed,
      id: asString(data.id, file.slice(0, -5)),
      name: asString(data.name, asString(data.id, file.slice(0, -5))),
      provider: asString(data.provider, "webhook"),
      enabled: Boolean(data.enabled),
      events: asStringArray(data.events)
    };
  });
}

export async function getRawTenantRelayForTest(
  tenantsRoot: string,
  clusterId: string,
  id: string
): Promise<{ id: string; relPath: string; targetUrl: string; data: Record<string, unknown> } | null> {
  if (!isSafeId(id)) return null;
  const relPath = path.join("relays", `${id}.json`);
  const raw = await readContainedUtf8(tenantsRoot, clusterId, relPath);
  if (!raw) return null;
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) return null;
  const config = isRecord(parsed.config) ? parsed.config : parsed;
  const targetUrl = asString(config.webhookUrl ?? config.url ?? parsed.webhookUrl ?? parsed.url, "");
  return { id, relPath, targetUrl, data: parsed };
}

export async function toggleTenantRelay(
  tenantsRoot: string,
  clusterId: string,
  id: string,
  enabled: boolean,
  nowMs: number
): Promise<Record<string, unknown> | null> {
  if (!isSafeId(id)) return null;
  const rel = path.join("relays", `${id}.json`);
  const raw = await readContainedUtf8(tenantsRoot, clusterId, rel);
  if (!raw) return null;
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) return null;
  const updated: Record<string, unknown> = { ...parsed, enabled, updatedAtMs: nowMs };
  await writeContainedJsonAtomic(tenantsRoot, clusterId, rel, updated);
  return redactMiniValue(updated) as Record<string, unknown>;
}

export async function listTenantBackups(
  tenantsRoot: string,
  clusterId: string
): Promise<Array<Record<string, unknown>>> {
  const entries = await readJsonDir(tenantsRoot, clusterId, ["backups"]);
  return entries.map(({ file, data }) => ({
    ...(redactMiniValue(data) as Record<string, unknown>),
    backupId: asString(data.backupId, file.slice(0, -5))
  }));
}

export async function listTenantActivity(
  tenantsRoot: string,
  clusterId: string,
  opts: { limit?: number; onlyErrors?: boolean; reqId?: string; q?: string }
): Promise<Array<Record<string, unknown>>> {
  const limit = Math.max(1, Math.min(200, Math.trunc(opts.limit ?? 80)));
  let raw: string | null = null;
  for (const rel of [path.join("audit", "activity.jsonl"), "activity.jsonl"]) {
    raw = await readContainedUtf8(tenantsRoot, clusterId, rel, 2 * 1024 * 1024);
    if (raw !== null) break;
  }
  if (!raw) return [];
  const q = (opts.q ?? "").trim().toLowerCase();
  const reqId = (opts.reqId ?? "").trim();
  const lines = raw.split(/\r?\n/).filter(line => line.trim().length > 0);
  const out: Array<Record<string, unknown>> = [];
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i -= 1) {
    try {
      const parsed: unknown = JSON.parse(lines[i]!);
      if (!isRecord(parsed)) continue;
      if (opts.onlyErrors && parsed.ok !== false && parsed.outcome !== "error" && parsed.outcome !== "denied") {
        continue;
      }
      if (reqId && asString(parsed.reqId, asString(parsed.requestId, "")) !== reqId) {
        continue;
      }
      const scrubbed = redactMiniValue(parsed) as Record<string, unknown>;
      if (q && !JSON.stringify(scrubbed).toLowerCase().includes(q)) {
        continue;
      }
      out.push(scrubbed);
    } catch {
      // Skip unparseable lines during display read.
    }
  }
  return out;
}

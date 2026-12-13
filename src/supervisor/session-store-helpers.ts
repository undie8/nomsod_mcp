import { randomBytes } from "node:crypto";
import type { URL } from "node:url";
import type {
  SessionCheckpoint,
  SessionFieldTruncation,
  SessionGetParams,
  SessionRecord
} from "../shared/session-types.js";
import { clipTextSafe, isWindowsReservedSegment } from "./cluster-sync-utils.js";

export const SESSION_ID_RE = /^[a-z0-9][a-z0-9_-]{0,95}$/;

export interface SessionQueryMatch {
  score: number;
  matchedFields: string[];
  snippet: string;
}

export function extractMatchSnippet(text: string, tokenLower: string, maxChars = 160): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (clean.length <= maxChars) return clean;
  const idx = clean.toLowerCase().indexOf(tokenLower);
  if (idx < 0) return clipTextSafe(clean, maxChars);
  const start = Math.max(0, idx - 48);
  const end = Math.min(clean.length, start + maxChars);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < clean.length ? "..." : "";
  return `${prefix}${clean.slice(start, end).trim()}${suffix}`;
}

export function scoreSessionQuery(rec: SessionRecord, rawQuery: string): SessionQueryMatch | null {
  const normalized = rawQuery.trim().toLowerCase();
  if (!normalized) return null;
  const tokens = Array.from(
    new Set(
      normalized
        .split(/\s+/)
        .map(t => t.trim())
        .filter(Boolean)
    )
  ).slice(0, 12);
  if (tokens.length === 0) return null;

  const checkpointsNewestFirst = [...rec.checkpoints].reverse().map(c => c.note);
  const accountEmails = rec.accountEmails?.length
    ? rec.accountEmails
    : rec.accountEmail
      ? [rec.accountEmail]
      : [];
  const fieldBuckets: Array<{ field: string; weight: number; values: string[] }> = [
    { field: "title", weight: 10, values: [rec.title] },
    { field: "tags", weight: 8, values: rec.tags },
    { field: "accountEmails", weight: 8, values: accountEmails },
    { field: "chatTitle", weight: 7, values: rec.chatTitle ? [rec.chatTitle] : [] },
    { field: "summary", weight: 5, values: [rec.summary] },
    { field: "currentState", weight: 4, values: [rec.currentState] },
    { field: "decisions", weight: 4, values: rec.decisions },
    { field: "nextSteps", weight: 3, values: rec.nextSteps },
    { field: "relatedRepos", weight: 3, values: rec.relatedRepos },
    { field: "devices", weight: 2, values: rec.devices },
    { field: "checkpoints", weight: 3, values: checkpointsNewestFirst }
  ];

  const matchedTokens = new Set<string>();
  const matchedFields: string[] = [];
  let score = 0;
  let bestSnippet = "";
  let bestSnippetWeight = -1;

  for (const bucket of fieldBuckets) {
    let bucketMatched = false;
    for (const val of bucket.values) {
      if (!val) continue;
      const lower = val.toLowerCase();
      let valueHitToken = "";
      for (const tok of tokens) {
        if (lower.includes(tok)) {
          matchedTokens.add(tok);
          score += bucket.weight;
          bucketMatched = true;
          if (!valueHitToken) valueHitToken = tok;
        }
      }
      if (tokens.length > 1 && lower.includes(normalized)) {
        score += Math.ceil(bucket.weight * 0.6);
        bucketMatched = true;
        valueHitToken = normalized;
      }
      if (valueHitToken && bucket.weight > bestSnippetWeight) {
        bestSnippetWeight = bucket.weight;
        bestSnippet = extractMatchSnippet(val, valueHitToken, 160);
      }
    }
    if (bucketMatched) {
      matchedFields.push(bucket.field);
    }
  }

  if (matchedTokens.size < tokens.length) {
    return null;
  }

  return {
    score,
    matchedFields,
    snippet: bestSnippet || clipTextSafe(rec.summary || rec.title, 160)
  };
}

/** Shared production query parser for GET /sessions/get (exported for direct testing). */
export function parseSessionGetQuery(url: URL): SessionGetParams {
  const sessionId = url.searchParams.get("sessionId") || undefined;
  const modeRaw = url.searchParams.get("mode") || undefined;
  const mode = modeRaw === "full" || modeRaw === "compact" ? modeRaw : undefined;
  const limitParam = url.searchParams.get("checkpointLimit");
  const offsetParam = url.searchParams.get("checkpointOffset");
  const limitRaw = limitParam !== null && limitParam.trim() !== "" ? Number(limitParam) : NaN;
  const offsetRaw = offsetParam !== null && offsetParam.trim() !== "" ? Number(offsetParam) : NaN;
  return {
    sessionId,
    mode,
    checkpointLimit: Number.isFinite(limitRaw) && limitRaw >= 0 ? Math.trunc(limitRaw) : undefined,
    checkpointOffset: Number.isFinite(offsetRaw) && offsetRaw >= 0 ? Math.trunc(offsetRaw) : undefined
  };
}

export function validateSessionId(raw: string): string {
  const normalized = (raw || "").trim().toLowerCase();
  if (!SESSION_ID_RE.test(normalized) || isWindowsReservedSegment(normalized)) {
    throw new Error(
      `Invalid sessionId "${raw}". Use 1-96 lowercase letters, digits, hyphens, or underscores (non-reserved).`
    );
  }
  return normalized;
}

export function generateSessionId(title: string | undefined, nowMs: number): string {
  const d = new Date(nowMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const slug = (title || "session")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const suffix = randomBytes(4).toString("hex");
  return `${y}${m}${day}-${slug || "session"}-${suffix}`;
}

export function normalizeStringList(
  items: string[] | undefined,
  maxItems: number,
  maxItemChars: number,
  fieldName: string,
  truncatedFields: string[],
  dedupe = false,
  truncationDetails?: Record<string, SessionFieldTruncation>
): string[] {
  if (!Array.isArray(items)) return [];
  const cleaned: string[] = [];
  const seen = new Set<string>();
  let overflowCount = 0;
  for (const item of items) {
    const trimmed = String(item ?? "").trim();
    if (!trimmed) continue;
    if (dedupe) {
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
    }
    if (cleaned.length >= maxItems) {
      if (!truncatedFields.includes(fieldName)) truncatedFields.push(fieldName);
      if (!truncationDetails) break;
      overflowCount += 1;
      continue;
    }
    cleaned.push(clipTextSafe(trimmed, maxItemChars, fieldName, truncatedFields, truncationDetails));
  }
  if (overflowCount > 0 && truncationDetails && !truncationDetails[fieldName]) {
    truncationDetails[fieldName] = { originalLength: cleaned.length + overflowCount, limit: maxItems };
  }
  return cleaned;
}

export function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every(item => typeof item === "string");
}

export function isValidCheckpoint(v: unknown): v is SessionCheckpoint {
  if (!v || typeof v !== "object") return false;
  const c = v as Partial<SessionCheckpoint>;
  return (
    typeof c.id === "string" &&
    typeof c.atMs === "number" &&
    Number.isFinite(c.atMs) &&
    typeof c.note === "string" &&
    typeof c.nodeName === "string"
  );
}

export function isValidSessionRecord(value: unknown, expectedId: string): value is SessionRecord {
  if (!value || typeof value !== "object") return false;
  const r = value as Partial<SessionRecord>;
  return (
    r.version === 1 &&
    r.sessionId === expectedId &&
    typeof r.title === "string" &&
    (r.status === "active" || r.status === "done") &&
    typeof r.summary === "string" &&
    typeof r.currentState === "string" &&
    typeof r.originNode === "string" &&
    isStringArray(r.tags) &&
    isStringArray(r.relatedRepos) &&
    isStringArray(r.devices) &&
    isStringArray(r.decisions) &&
    isStringArray(r.nextSteps) &&
    Array.isArray(r.checkpoints) &&
    r.checkpoints.every(isValidCheckpoint) &&
    typeof r.totalCheckpointsRecorded === "number" &&
    Number.isFinite(r.totalCheckpointsRecorded) &&
    typeof r.createdAtMs === "number" &&
    Number.isFinite(r.createdAtMs) &&
    typeof r.updatedAtMs === "number" &&
    Number.isFinite(r.updatedAtMs) &&
    (r.closedAtMs === null || (typeof r.closedAtMs === "number" && Number.isFinite(r.closedAtMs)))
  );
}

export function mergeConcurrentSessionRecord(
  local: SessionRecord,
  remote: SessionRecord,
  maxCheckpoints: number,
  nowMs: number,
  nodeName: string
): SessionRecord | null {
  const remoteCpIds = new Set(remote.checkpoints.map(c => c.id));
  const missingCps = local.checkpoints.filter(c => !remoteCpIds.has(c.id));

  const remoteEmails = new Set(
    [...(remote.accountEmails || []), ...(remote.accountEmail ? [remote.accountEmail] : [])].map(
      e => e.toLowerCase()
    )
  );
  const localEmails = [
    ...(local.accountEmails || []),
    ...(local.accountEmail ? [local.accountEmail] : [])
  ].filter(Boolean);
  const missingEmails = localEmails.filter(e => !remoteEmails.has(e.toLowerCase()));

  const diverged = missingCps.length > 0;
  const remoteTags = new Set(remote.tags.map(t => t.toLowerCase()));
  const missingTags = diverged
    ? local.tags.filter(t => !remoteTags.has(t.toLowerCase()))
    : [];

  if (missingCps.length === 0 && missingEmails.length === 0) {
    return null;
  }

  const mergedCheckpoints = [...remote.checkpoints, ...missingCps].sort((a, b) =>
    a.atMs !== b.atMs ? a.atMs - b.atMs : a.id.localeCompare(b.id)
  );
  if (mergedCheckpoints.length > maxCheckpoints) {
    mergedCheckpoints.splice(0, mergedCheckpoints.length - maxCheckpoints);
  }

  const remoteEmailList = Array.from(
    new Set(
      [...(remote.accountEmails || []), ...(remote.accountEmail ? [remote.accountEmail] : [])].filter(
        Boolean
      )
    )
  );
  const mergedEmails = Array.from(new Set([...remoteEmailList, ...missingEmails])).slice(0, 20);

  const mergedTags = [...remote.tags, ...missingTags].slice(0, 20);

  const checkpointsChanged =
    mergedCheckpoints.length !== remote.checkpoints.length ||
    mergedCheckpoints.some((cp, i) => cp.id !== remote.checkpoints[i]?.id);
  const emailsChanged =
    mergedEmails.length !== remoteEmailList.length ||
    mergedEmails.some((e, i) => e.toLowerCase() !== remoteEmailList[i]?.toLowerCase());
  const tagsChanged =
    mergedTags.length !== remote.tags.length ||
    mergedTags.some((t, i) => t.toLowerCase() !== remote.tags[i]?.toLowerCase());

  if (!checkpointsChanged && !emailsChanged && !tagsChanged) {
    return null;
  }

  const mergedUpdatedAtMs = Math.max(nowMs, remote.updatedAtMs + 1, local.updatedAtMs + 1);

  return {
    ...remote,
    tags: mergedTags,
    ...(mergedEmails.length > 0 ? { accountEmails: mergedEmails } : {}),
    ...(!remote.accountEmail && local.accountEmail ? { accountEmail: local.accountEmail } : {}),
    ...(!remote.chatPlatform && local.chatPlatform ? { chatPlatform: local.chatPlatform } : {}),
    ...(!remote.chatTitle && local.chatTitle ? { chatTitle: local.chatTitle } : {}),
    ...(!remote.conversationUrl && local.conversationUrl
      ? { conversationUrl: local.conversationUrl }
      : {}),
    checkpoints: mergedCheckpoints,
    totalCheckpointsRecorded: Math.max(
      remote.totalCheckpointsRecorded,
      local.totalCheckpointsRecorded,
      mergedCheckpoints.length
    ),
    updatedAtMs: mergedUpdatedAtMs,
    originNode: nodeName
  };
}

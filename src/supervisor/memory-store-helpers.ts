import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import type {
  MemoryRecord,
  MemoryRevisionEntry,
  MemoryVersionBump
} from "../shared/memory-types.js";
import { isWindowsReservedSegment, sha256Utf8 } from "./cluster-sync-utils.js";
import type { WeightedFieldBucket } from "./search-index.js";

export const MEMORY_ID_RE = /^[a-z0-9][a-z0-9_-]{0,95}$/;
export const CATEGORY_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const REVISION_RE = /^(\d{1,6})\.(\d{1,6})$/;

const THAI_OR_CJK_RE = /[\u0E00-\u0E7F\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/;
const THAI_DIFF_SEGMENTER =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("th", { granularity: "word" })
    : null;

export function parseRevision(raw?: string): string | null {
  if (typeof raw !== "string") return null;
  const m = REVISION_RE.exec(raw.trim());
  if (!m) return null;
  return `${Number(m[1])}.${Number(m[2])}`;
}

export function normalizeRevision(raw?: string): string {
  return parseRevision(raw) ?? "1.0";
}

export function bumpRevision(current: string, bump: MemoryVersionBump): string {
  const m = REVISION_RE.exec(normalizeRevision(current));
  const major = m ? Number(m[1]) : 1;
  const minor = m ? Number(m[2]) : 0;
  return bump === "major" ? `${major + 1}.0` : `${major}.${minor + 1}`;
}

function addDiffToken(counts: Map<string, number>, tok: string): void {
  if (!tok) return;
  counts.set(tok, (counts.get(tok) ?? 0) + 1);
}

function tokenizeForDiff(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  const parts = text
    .toLowerCase()
    .split(/[\s.,;:!?()[\]{}<>"'`/\\|+=*-]+/)
    .filter(Boolean);
  for (const part of parts) {
    if (THAI_OR_CJK_RE.test(part)) {
      let segmented = 0;
      if (THAI_DIFF_SEGMENTER) {
        for (const seg of THAI_DIFF_SEGMENTER.segment(part)) {
          if (seg.isWordLike && seg.segment.trim()) {
            addDiffToken(counts, seg.segment.trim());
            segmented += 1;
          }
        }
      }
      if (segmented <= 1 && part.length >= 4) {
        const chars = Array.from(part);
        for (let i = 0; i <= chars.length - 3; i++) {
          addDiffToken(counts, chars.slice(i, i + 3).join(""));
        }
      } else if (segmented === 0) {
        addDiffToken(counts, part);
      }
    } else {
      addDiffToken(counts, part);
    }
  }
  return counts;
}

export function detectMemoryBump(
  prev: { title: string; category: string; content: string },
  next: { title: string; category: string; content: string }
): MemoryVersionBump {
  if (prev.category !== next.category) return "major";
  const prevText = `${prev.title}\n${prev.content}`;
  const nextText = `${next.title}\n${next.content}`;
  const a = tokenizeForDiff(prevText);
  const b = tokenizeForDiff(nextText);
  let totalA = 0;
  let totalB = 0;
  let overlap = 0;
  for (const [tok, cnt] of a) {
    totalA += cnt;
    const bCnt = b.get(tok);
    if (bCnt) overlap += Math.min(cnt, bCnt);
  }
  for (const cnt of b.values()) totalB += cnt;
  if (totalA + totalB === 0) return "minor";
  const diceDistance = 1 - (2 * overlap) / (totalA + totalB);
  return diceDistance >= 0.35 ? "major" : "minor";
}

export function sameTagSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  if (setA.size !== b.length) return false;
  for (const item of b) {
    if (!setA.has(item)) return false;
  }
  return true;
}

export interface MemoryQueryMatch {
  score: number;
  matchedFields: string[];
  snippet: string;
}

export function validateMemoryId(raw: string): string {
  const normalized = (raw || "").trim().toLowerCase();
  if (!MEMORY_ID_RE.test(normalized) || isWindowsReservedSegment(normalized)) {
    throw new Error(
      `Invalid memoryId "${raw}": must match /^[a-z0-9][a-z0-9_-]{0,95}$/ and not be a reserved name.`
    );
  }
  return normalized;
}

export function normalizeCategory(raw?: string): string {
  const cleaned = (raw || "general")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (!cleaned || !CATEGORY_RE.test(cleaned)) return "general";
  return cleaned;
}

export function generateMemoryId(title: string, category: string): string {
  const slugBase = `${category}-${title}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const rand = randomBytes(4).toString("hex");
  const candidate = slugBase ? `${slugBase}-${rand}` : `mem-${rand}`;
  return validateMemoryId(candidate);
}

export function buildMemorySearchBuckets(rec: MemoryRecord): WeightedFieldBucket[] {
  return [
    { field: "title", weight: 10, values: [rec.title] },
    { field: "memoryId", weight: 8, values: [rec.memoryId] },
    { field: "tags", weight: 8, values: rec.tags },
    { field: "category", weight: 6, values: [rec.category] },
    { field: "accountEmail", weight: 6, values: rec.accountEmail ? [rec.accountEmail] : [] },
    { field: "sourceSessionId", weight: 4, values: rec.sourceSessionId ? [rec.sourceSessionId] : [] },
    { field: "content", weight: 4, values: [rec.content] }
  ];
}

export function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(JSON.stringify(value));
}

export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function revisionHistoryKey(entry: {
  revision?: string;
  updatedAtMs: number;
  originNode: string;
  title: string;
  category: string;
  content: string;
}): string {
  return [
    normalizeRevision(entry.revision),
    String(entry.updatedAtMs),
    entry.originNode,
    sha256Utf8(`${entry.title}\0${entry.category}\0${entry.content}`)
  ].join("\0");
}

export function mergeMemoryRevisionHistory(
  winner: MemoryRecord,
  loser: MemoryRecord | null,
  maxRevisions: number
): { history: MemoryRevisionEntry[]; changed: boolean } {
  const cap = Math.max(0, Math.trunc(maxRevisions));
  const winnerHistory = winner.history ?? [];
  if (!loser || cap === 0) {
    return { history: winnerHistory.slice(0, cap), changed: false };
  }

  const winnerCurrentKey = revisionHistoryKey({
    revision: winner.revision,
    updatedAtMs: winner.updatedAtMs,
    originNode: winner.originNode,
    title: winner.title,
    category: winner.category,
    content: winner.content
  });

  const byKey = new Map<string, MemoryRevisionEntry>();
  const addEntry = (entry: MemoryRevisionEntry): void => {
    const key = revisionHistoryKey(entry);
    if (key === winnerCurrentKey || byKey.has(key)) return;
    byKey.set(key, {
      ...entry,
      revision: normalizeRevision(entry.revision),
      tags: [...entry.tags]
    });
  };

  for (const item of winnerHistory) {
    addEntry(item);
  }

  const differsFromWinner =
    loser.title !== winner.title ||
    loser.category !== winner.category ||
    loser.content !== winner.content ||
    !sameTagSet(loser.tags, winner.tags);
  if (differsFromWinner) {
    addEntry({
      revision: normalizeRevision(loser.revision),
      title: loser.title,
      category: loser.category,
      tags: [...loser.tags],
      content: loser.content,
      updatedAtMs: loser.updatedAtMs,
      originNode: loser.originNode,
      changeNote: loser.changeNote || `Merged concurrent edit from ${loser.originNode}`
    });
  }

  for (const item of loser.history ?? []) {
    addEntry(item);
  }

  const merged = Array.from(byKey.values())
    .sort((a, b) => {
      if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
      const nodeCmp = compareCodeUnits(b.originNode, a.originNode);
      if (nodeCmp !== 0) return nodeCmp;
      const revCmp = compareCodeUnits(b.revision, a.revision);
      if (revCmp !== 0) return revCmp;
      return compareCodeUnits(revisionHistoryKey(b), revisionHistoryKey(a));
    })
    .slice(0, cap);

  const prevKeys = winnerHistory.slice(0, cap).map(revisionHistoryKey);
  const nextKeys = merged.map(revisionHistoryKey);
  const changed =
    prevKeys.length !== nextKeys.length || prevKeys.some((key, idx) => key !== nextKeys[idx]);
  return { history: merged, changed };
}

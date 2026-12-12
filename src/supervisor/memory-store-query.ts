import type {
  MemoryGetParams,
  MemoryGetResult,
  MemoryListItem,
  MemoryRecord,
  MemorySearchParams,
  MemorySearchResult
} from "../shared/memory-types.js";
import {
  clampInt,
  clipTextSafe,
  estimateTokens,
  normalizeOptionalEmail
} from "./cluster-sync-utils.js";
import {
  searchWeightedDocuments,
  type PreparedSearchDocument
} from "./search-index.js";
import {
  normalizeCategory,
  normalizeRevision,
  parseRevision,
  type MemoryQueryMatch
} from "./memory-store-helpers.js";

export const MAX_SEARCH_CONTENT_TOTAL_CHARS = 32_000;

export interface LoadedMemoryEntry {
  record: MemoryRecord;
  sha256: string;
  preparedSearch: PreparedSearchDocument;
}

export function searchLoadedMemories(
  allRecords: LoadedMemoryEntry[],
  params: MemorySearchParams | undefined,
  opts: { nodeName: string; nowMs: number }
): MemorySearchResult {
  const queryText = params?.query?.trim() || "";
  const categoryFilter = params?.category ? normalizeCategory(params.category) : "";
  const tagFilter = params?.tag?.trim().toLowerCase() || "";
  const accountEmailFilter =
    normalizeOptionalEmail(params?.accountEmail) || params?.accountEmail?.trim().toLowerCase() || "";
  const observationTypeFilter = params?.observationType;
  const needsReviewFilter = typeof params?.needsReview === "boolean" ? params.needsReview : undefined;
  const sinceMs =
    typeof params?.sinceMs === "number" && Number.isFinite(params.sinceMs) && params.sinceMs > 0
      ? Math.trunc(params.sinceMs)
      : undefined;
  const untilMs =
    typeof params?.untilMs === "number" && Number.isFinite(params.untilMs) && params.untilMs > 0
      ? Math.trunc(params.untilMs)
      : undefined;
  const limit = clampInt(params?.limit, 20, 1, 50);
  const includeContent = Boolean(params?.includeContent);

  const sortedRecords = [...allRecords].sort((a, b) => b.record.updatedAtMs - a.record.updatedAtMs);

  const preFiltered: LoadedMemoryEntry[] = [];
  for (const loaded of sortedRecords) {
    if (categoryFilter && loaded.record.category !== categoryFilter) continue;
    if (tagFilter && !loaded.record.tags.some(t => t.toLowerCase() === tagFilter)) continue;
    if (
      accountEmailFilter &&
      (loaded.record.accountEmail || "").toLowerCase() !== accountEmailFilter
    ) {
      continue;
    }
    if (sinceMs !== undefined && loaded.record.updatedAtMs < sinceMs) continue;
    if (untilMs !== undefined && loaded.record.updatedAtMs > untilMs) continue;
    if (observationTypeFilter && loaded.record.observationType !== observationTypeFilter) continue;
    if (needsReviewFilter !== undefined && Boolean(loaded.record.needsReview) !== needsReviewFilter) continue;
    preFiltered.push(loaded);
  }

  let scored: Array<{ loaded: LoadedMemoryEntry; match: MemoryQueryMatch | null }>;
  if (queryText) {
    const searchHits = searchWeightedDocuments(
      preFiltered.map(loaded => ({
        item: loaded,
        fallbackText: loaded.record.content || loaded.record.title,
        prepared: loaded.preparedSearch
      })),
      queryText
    );
    scored = searchHits
      .sort((a, b) => {
        const diff = b.score - a.score;
        if (diff !== 0) return diff;
        return b.item.record.updatedAtMs - a.item.record.updatedAtMs;
      })
      .map(h => ({
        loaded: h.item,
        match: { score: h.score, matchedFields: h.matchedFields, snippet: h.snippet }
      }));
  } else {
    scored = preFiltered.map(loaded => ({ loaded, match: null }));
  }

  let remainingContentChars = MAX_SEARCH_CONTENT_TOTAL_CHARS;
  const memories: MemoryListItem[] = scored.slice(0, limit).map(({ loaded, match }) => {
    const rec = loaded.record;
    const item: MemoryListItem = {
      memoryId: rec.memoryId,
      title: rec.title,
      category: rec.category,
      tags: [...rec.tags],
      revision: normalizeRevision(rec.revision),
      historyCount: rec.history?.length ?? 0,
      preview: clipTextSafe(rec.content.replace(/\s+/g, " ").trim(), 160),
      contentChars: rec.content.length,
      estimatedTokens: estimateTokens(rec.content),
      updatedAtMs: rec.updatedAtMs,
      originNode: rec.originNode,
      ...(rec.accountEmail ? { accountEmail: rec.accountEmail } : {}),
      ...(rec.chatPlatform ? { chatPlatform: rec.chatPlatform } : {}),
      ...(rec.sourceSessionId ? { sourceSessionId: rec.sourceSessionId } : {}),
      ...(rec.observationType ? { observationType: rec.observationType } : {}),
      ...(rec.needsReview ? { needsReview: true } : {}),
      ...(rec.lastVerifiedAtMs !== undefined ? { lastVerifiedAtMs: rec.lastVerifiedAtMs } : {}),
      ...(rec.expiresAtMs !== undefined ? { expiresAtMs: rec.expiresAtMs } : {}),
      ...(rec.expiresAtMs !== undefined && rec.expiresAtMs <= opts.nowMs ? { expired: true } : {})
    };
    if (includeContent) {
      item.sha256 = loaded.sha256;
      if (rec.content.length <= remainingContentChars) {
        item.content = rec.content;
        remainingContentChars -= rec.content.length;
      } else if (remainingContentChars >= 4) {
        item.content = clipTextSafe(rec.content, remainingContentChars);
        item.contentTruncated = true;
        remainingContentChars = 0;
      } else {
        item.contentTruncated = true;
      }
    }
    if (match) {
      item.matchScore = match.score;
      item.matchSnippet = match.snippet;
      item.matchedFields = match.matchedFields;
    }
    return item;
  });

  const result: MemorySearchResult = {
    nodeName: opts.nodeName,
    total: scored.length,
    memories
  };
  if (queryText) result.query = queryText;
  return result;
}

export function formatMemoryGetResult(
  record: MemoryRecord,
  sha256: string,
  params: MemoryGetParams
): MemoryGetResult {
  const rev = normalizeRevision(record.revision);
  const history = record.history ?? [];
  const historyCount = history.length;
  const includeHistory = Boolean(params.includeHistory);
  let memoryView: MemoryRecord;
  if (includeHistory) {
    memoryView = {
      ...record,
      tags: [...record.tags],
      revision: rev,
      ...(historyCount > 0
        ? { history: history.map(h => ({ ...h, tags: [...h.tags] })) }
        : {})
    };
  } else {
    const { history: _omitted, ...rest } = record;
    memoryView = { ...rest, tags: [...record.tags], revision: rev };
  }
  const result: MemoryGetResult = {
    found: true,
    memory: memoryView,
    sha256,
    historyCount
  };
  if (params.revision !== undefined) {
    const targetRev = parseRevision(params.revision);
    if (!targetRev) {
      result.requestedRevision = null;
    } else if (targetRev === rev) {
      result.requestedRevision = {
        revision: rev,
        title: record.title,
        category: record.category,
        tags: [...record.tags],
        content: record.content,
        updatedAtMs: record.updatedAtMs,
        originNode: record.originNode,
        ...(record.changeNote ? { changeNote: record.changeNote } : {})
      };
    } else {
      const matched = history.find(h => normalizeRevision(h.revision) === targetRev);
      result.requestedRevision = matched ? { ...matched, tags: [...matched.tags] } : null;
    }
  }
  return result;
}

export function findSimilarMemories(
  candidates: Array<{
    item: MemoryRecord;
    fallbackText: string;
    prepared: PreparedSearchDocument;
  }>,
  title: string,
  limit = 3
): Array<{ memoryId: string; title: string; score: number }> | undefined {
  if (candidates.length === 0) return undefined;
  const hits = searchWeightedDocuments(candidates, title)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
  if (hits.length === 0) return undefined;
  return hits.map(h => ({
    memoryId: h.item.memoryId,
    title: h.item.title,
    score: h.score
  }));
}

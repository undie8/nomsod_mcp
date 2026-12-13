import { randomBytes } from "node:crypto";
import type {
  SessionCheckpoint,
  SessionCloseParams,
  SessionFieldTruncation,
  SessionGetParams,
  SessionGetResult,
  SessionListItem,
  SessionListParams,
  SessionListResult,
  SessionRecord,
  SessionSaveParams
} from "../shared/session-types.js";
import {
  clampInt,
  clipTextSafe,
  normalizeOptionalEmail,
  normalizeOptionalHttpsUrl,
  stripPrivateTags
} from "./cluster-sync-utils.js";
import { searchWeightedDocuments } from "./search-index.js";
import { normalizeStringList, type SessionQueryMatch } from "./session-store-helpers.js";

export const COMPACT_SUMMARY_CHARS = 1_000;
export const COMPACT_STATE_CHARS = 1_600;
export const COMPACT_DEFAULT_CHECKPOINTS = 5;
export const COMPACT_LIST_ITEMS = 10;
export const COMPACT_LIST_ITEM_CHARS = 240;
export const STALE_ACTIVE_SESSION_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_STALE_IDS_REPORTED = 20;

export function filterAndScoreSessions(
  allRecords: SessionRecord[],
  params: SessionListParams | undefined,
  nodeName: string,
  nowMs: number
): SessionListResult {
  const queryText = params?.query?.trim() || "";
  const statusFilter = params?.status || (queryText ? "all" : "active");
  const tagFilter = params?.tag?.trim().toLowerCase() || "";
  const accountEmailFilter =
    normalizeOptionalEmail(params?.accountEmail) || params?.accountEmail?.trim().toLowerCase() || "";
  const chatPlatformFilter = params?.chatPlatform?.trim().toLowerCase() || "";
  const repoFilter = params?.repo?.trim().toLowerCase() || "";
  const deviceFilter = params?.device?.trim().toLowerCase() || "";
  const sinceMs =
    typeof params?.sinceMs === "number" && Number.isFinite(params.sinceMs) && params.sinceMs > 0
      ? Math.trunc(params.sinceMs)
      : undefined;
  const untilMs =
    typeof params?.untilMs === "number" && Number.isFinite(params.untilMs) && params.untilMs > 0
      ? Math.trunc(params.untilMs)
      : undefined;
  const limit = clampInt(params?.limit, 10, 1, 200);

  const sortedRecords = [...allRecords].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  const activeRecords = sortedRecords.filter(r => r.status === "active");
  const activeCount = activeRecords.length;
  const staleActiveRecords = activeRecords.filter(
    r => nowMs - r.updatedAtMs >= STALE_ACTIVE_SESSION_MS
  );

  const preFiltered = sortedRecords.filter(rec => {
    if (statusFilter !== "all" && rec.status !== statusFilter) return false;
    if (tagFilter && !rec.tags.some(t => t.toLowerCase() === tagFilter)) return false;
    if (accountEmailFilter) {
      const recEmails = [
        ...(rec.accountEmails || []),
        ...(rec.accountEmail ? [rec.accountEmail] : [])
      ].map(e => e.toLowerCase());
      if (!recEmails.includes(accountEmailFilter)) return false;
    }
    if (chatPlatformFilter && (rec.chatPlatform || "").toLowerCase() !== chatPlatformFilter) {
      return false;
    }
    if (repoFilter && !rec.relatedRepos.some(r => r.toLowerCase().includes(repoFilter))) {
      return false;
    }
    if (
      deviceFilter &&
      rec.originNode.toLowerCase() !== deviceFilter &&
      !rec.devices.some(d => d.toLowerCase() === deviceFilter)
    ) {
      return false;
    }
    if (sinceMs !== undefined && rec.updatedAtMs < sinceMs) return false;
    if (untilMs !== undefined && rec.updatedAtMs > untilMs) return false;
    return true;
  });

  let scored: Array<{ rec: SessionRecord; match: SessionQueryMatch | null }>;
  if (queryText) {
    const hits = searchWeightedDocuments(
      preFiltered.map(rec => ({
        item: rec,
        fallbackText: rec.summary || rec.title,
        buckets: [
          { field: "title", weight: 10, values: [rec.title] },
          { field: "tags", weight: 8, values: rec.tags },
          {
            field: "accountEmails",
            weight: 8,
            values: rec.accountEmails?.length
              ? rec.accountEmails
              : rec.accountEmail
                ? [rec.accountEmail]
                : []
          },
          { field: "chatTitle", weight: 7, values: rec.chatTitle ? [rec.chatTitle] : [] },
          { field: "summary", weight: 5, values: [rec.summary] },
          { field: "currentState", weight: 4, values: [rec.currentState] },
          { field: "decisions", weight: 4, values: rec.decisions },
          { field: "nextSteps", weight: 3, values: rec.nextSteps },
          { field: "relatedRepos", weight: 3, values: rec.relatedRepos },
          { field: "devices", weight: 2, values: rec.devices },
          { field: "checkpoints", weight: 3, values: [...rec.checkpoints].reverse().map(c => c.note) }
        ]
      })),
      queryText
    );
    scored = hits
      .sort((a, b) => {
        const scoreDiff = b.score - a.score;
        if (scoreDiff !== 0) return scoreDiff;
        return b.item.updatedAtMs - a.item.updatedAtMs;
      })
      .map(h => ({
        rec: h.item,
        match: { score: h.score, matchedFields: h.matchedFields, snippet: h.snippet }
      }));
  } else {
    scored = preFiltered.map(rec => ({ rec, match: null }));
  }

  const sessions: SessionListItem[] = scored.slice(0, limit).map(({ rec, match }) => {
    const compactChars =
      Math.min(rec.summary.length, COMPACT_SUMMARY_CHARS) +
      Math.min(rec.currentState.length, COMPACT_STATE_CHARS) +
      rec.decisions.slice(0, COMPACT_LIST_ITEMS).reduce((acc, s) => acc + Math.min(s.length, COMPACT_LIST_ITEM_CHARS), 0) +
      rec.nextSteps.slice(0, COMPACT_LIST_ITEMS).reduce((acc, s) => acc + Math.min(s.length, COMPACT_LIST_ITEM_CHARS), 0) +
      rec.checkpoints.slice(-COMPACT_DEFAULT_CHECKPOINTS).reduce((acc, c) => acc + c.note.length + 40, 0);
    const fullChars =
      rec.summary.length +
      rec.currentState.length +
      rec.decisions.reduce((acc, s) => acc + s.length, 0) +
      rec.nextSteps.reduce((acc, s) => acc + s.length, 0) +
      rec.checkpoints.reduce((acc, c) => acc + c.note.length + 40, 0);
    const item: SessionListItem = {
      sessionId: rec.sessionId,
      title: rec.title,
      status: rec.status,
      tags: rec.tags,
      summaryPreview: clipTextSafe(rec.summary, 160),
      checkpointCount: rec.checkpoints.length,
      estimatedCompactTokens: Math.max(1, Math.ceil(compactChars / 4)),
      estimatedFullTokens: Math.max(1, Math.ceil(fullChars / 4)),
      updatedAtMs: rec.updatedAtMs,
      originNode: rec.originNode,
      ...(rec.accountEmail ? { accountEmail: rec.accountEmail } : {}),
      ...(rec.accountEmails?.length ? { accountEmails: rec.accountEmails } : {}),
      ...(rec.chatPlatform ? { chatPlatform: rec.chatPlatform } : {}),
      ...(rec.chatTitle ? { chatTitle: rec.chatTitle } : {})
    };
    if (match) {
      item.matchScore = match.score;
      item.matchSnippet = match.snippet;
      item.matchedFields = match.matchedFields;
    }
    if (rec.status === "active" && nowMs - rec.updatedAtMs >= STALE_ACTIVE_SESSION_MS) {
      item.staleDays = Math.floor((nowMs - rec.updatedAtMs) / (24 * 60 * 60 * 1000));
    }
    return item;
  });

  const result: SessionListResult = {
    nodeName,
    total: scored.length,
    activeCount,
    sessions
  };
  if (queryText) {
    result.query = queryText;
  }
  if (staleActiveRecords.length > 0) {
    result.staleActiveCount = staleActiveRecords.length;
    result.staleActiveSessionIds = staleActiveRecords
      .slice(0, MAX_STALE_IDS_REPORTED)
      .map(r => r.sessionId);
  }
  return result;
}

export function buildSessionGetView(
  record: SessionRecord,
  params: SessionGetParams | undefined,
  maxCheckpoints: number,
  sha256: string | undefined
): SessionGetResult {
  const mode: "compact" | "full" = params?.mode === "full" ? "full" : "compact";
  const totalCheckpoints = record.checkpoints.length;
  const paginationCap = Math.max(maxCheckpoints, totalCheckpoints, 1);
  const checkpointLimit = clampInt(
    params?.checkpointLimit,
    mode === "full" ? paginationCap : COMPACT_DEFAULT_CHECKPOINTS,
    0,
    paginationCap
  );
  const checkpointOffset = clampInt(params?.checkpointOffset, 0, 0, paginationCap);

  const endIdx = Math.max(0, totalCheckpoints - checkpointOffset);
  const startIdx = Math.max(0, endIdx - checkpointLimit);
  const slicedCheckpoints = record.checkpoints.slice(startIdx, endIdx);
  const hasMoreCheckpoints = startIdx > 0;

  const truncatedFields: string[] = [];
  const viewSession: SessionRecord =
    mode === "full"
      ? {
          ...record,
          checkpoints: slicedCheckpoints
        }
      : {
          ...record,
          summary: clipTextSafe(record.summary, COMPACT_SUMMARY_CHARS, "summary", truncatedFields),
          currentState: clipTextSafe(
            record.currentState,
            COMPACT_STATE_CHARS,
            "currentState",
            truncatedFields
          ),
          decisions: normalizeStringList(
            record.decisions,
            COMPACT_LIST_ITEMS,
            COMPACT_LIST_ITEM_CHARS,
            "decisions",
            truncatedFields
          ),
          nextSteps: normalizeStringList(
            record.nextSteps,
            COMPACT_LIST_ITEMS,
            COMPACT_LIST_ITEM_CHARS,
            "nextSteps",
            truncatedFields
          ),
          checkpoints: slicedCheckpoints
        };

  return {
    found: true,
    mode,
    session: viewSession,
    ...(sha256 ? { sha256 } : {}),
    checkpointsReturned: slicedCheckpoints.length,
    checkpointsTotal: totalCheckpoints,
    hasMoreCheckpoints,
    truncatedFields
  };
}

export function buildSavedSessionRecord(opts: {
  sessionId: string;
  existing: SessionRecord | null;
  params: SessionSaveParams;
  updatedAtMs: number;
  nodeName: string;
  maxFieldChars: number;
  maxListItems: number;
  maxItemChars: number;
  maxCheckpointNoteChars?: number;
  maxCheckpoints: number;
}): {
  record: SessionRecord;
  truncatedFields: string[];
  truncationDetails?: Record<string, SessionFieldTruncation>;
  privateBlocksStripped: number;
} {
  const {
    sessionId,
    existing,
    params,
    updatedAtMs,
    nodeName,
    maxFieldChars,
    maxListItems,
    maxItemChars,
    maxCheckpointNoteChars,
    maxCheckpoints
  } = opts;
  const noteLimit = maxCheckpointNoteChars ?? maxItemChars;
  const truncatedFields: string[] = [];
  const truncationDetails: Record<string, SessionFieldTruncation> = {};
  let privateBlocksStripped = 0;

  const cleanText = (val: string): string => {
    const stripped = stripPrivateTags(val);
    privateBlocksStripped += stripped.strippedCount;
    return stripped.text;
  };
  const cleanList = (arr: string[]): string[] => arr.map(cleanText).filter(Boolean);

  const title = clipTextSafe(
    cleanText((params.title ?? existing?.title ?? sessionId).trim()) || sessionId,
    200,
    "title",
    truncatedFields,
    truncationDetails
  );
  const summary =
    params.summary !== undefined
      ? clipTextSafe(cleanText(params.summary.trim()), maxFieldChars, "summary", truncatedFields, truncationDetails)
      : existing?.summary ?? "";
  const currentState =
    params.currentState !== undefined
      ? clipTextSafe(cleanText(params.currentState.trim()), maxFieldChars, "currentState", truncatedFields, truncationDetails)
      : existing?.currentState ?? "";
  const baseTags =
    params.tags !== undefined
      ? normalizeStringList(params.tags, 20, 48, "tags", truncatedFields, true, truncationDetails)
      : existing?.tags ?? [];
  const tags =
    params.addTags && params.addTags.length > 0
      ? normalizeStringList([...baseTags, ...params.addTags], 20, 48, "tags", truncatedFields, true, truncationDetails)
      : baseTags;
  const relatedRepos =
    params.relatedRepos !== undefined
      ? normalizeStringList(params.relatedRepos, 20, 260, "relatedRepos", truncatedFields, true, truncationDetails)
      : existing?.relatedRepos ?? [];
  const devices =
    params.devices !== undefined
      ? normalizeStringList(params.devices, 20, 64, "devices", truncatedFields, true, truncationDetails)
      : existing?.devices ?? [];
  const baseDecisions =
    params.decisions !== undefined
      ? normalizeStringList(cleanList(params.decisions), maxListItems, maxItemChars, "decisions", truncatedFields, false, truncationDetails)
      : existing?.decisions ?? [];
  const decisions =
    params.appendDecisions && params.appendDecisions.length > 0
      ? normalizeStringList(
          [...baseDecisions, ...cleanList(params.appendDecisions)],
          maxListItems,
          maxItemChars,
          "decisions",
          truncatedFields,
          false,
          truncationDetails
        )
      : baseDecisions;
  const baseNextSteps =
    params.nextSteps !== undefined
      ? normalizeStringList(cleanList(params.nextSteps), maxListItems, maxItemChars, "nextSteps", truncatedFields, false, truncationDetails)
      : existing?.nextSteps ?? [];
  const nextSteps =
    params.appendNextSteps && params.appendNextSteps.length > 0
      ? normalizeStringList(
          [...baseNextSteps, ...cleanList(params.appendNextSteps)],
          maxListItems,
          maxItemChars,
          "nextSteps",
          truncatedFields,
          false,
          truncationDetails
        )
      : baseNextSteps;

  const normalizedAccountEmail = normalizeOptionalEmail(params.accountEmail);
  const accountEmail = normalizedAccountEmail ?? existing?.accountEmail;
  const accountEmails = Array.from(
    new Set(
      [
        ...(existing?.accountEmails ?? []),
        ...(existing?.accountEmail ? [existing.accountEmail] : []),
        ...(accountEmail ? [accountEmail] : [])
      ].filter(Boolean)
    )
  ).slice(0, 20);
  const chatPlatform =
    params.chatPlatform !== undefined
      ? clipTextSafe(params.chatPlatform.trim().toLowerCase(), 64, "chatPlatform", truncatedFields, truncationDetails) ||
        undefined
      : existing?.chatPlatform;
  const chatTitle =
    params.chatTitle !== undefined
      ? clipTextSafe(params.chatTitle.trim(), 200, "chatTitle", truncatedFields, truncationDetails) || undefined
      : existing?.chatTitle;
  const conversationUrl =
    params.conversationUrl !== undefined
      ? normalizeOptionalHttpsUrl(params.conversationUrl)
      : existing?.conversationUrl;
  const relatedMemoryIds =
    params.relatedMemoryIds !== undefined
      ? normalizeStringList(params.relatedMemoryIds, 20, 96, "relatedMemoryIds", truncatedFields, true, truncationDetails)
      : existing?.relatedMemoryIds;

  const checkpoints: SessionCheckpoint[] = [...(existing?.checkpoints ?? [])];
  let totalCheckpointsRecorded = existing?.totalCheckpointsRecorded ?? checkpoints.length;

  if (params.checkpointNote && params.checkpointNote.trim()) {
    const cleanedNote = cleanText(params.checkpointNote.trim());
    if (cleanedNote) {
      const note = clipTextSafe(cleanedNote, noteLimit, "checkpointNote", truncatedFields, truncationDetails);
      checkpoints.push({
        id: `cp_${updatedAtMs}_${randomBytes(2).toString("hex")}`,
        atMs: updatedAtMs,
        note,
        nodeName,
        ...(accountEmail ? { accountEmail } : {}),
        ...(chatPlatform ? { chatPlatform } : {}),
        ...(chatTitle ? { chatTitle } : {})
      });
      totalCheckpointsRecorded += 1;
      if (checkpoints.length > maxCheckpoints) {
        checkpoints.splice(0, checkpoints.length - maxCheckpoints);
      }
    }
  }

  const record: SessionRecord = {
    version: 1,
    sessionId,
    title,
    status: "active",
    tags,
    relatedRepos,
    devices,
    summary,
    currentState,
    decisions,
    nextSteps,
    checkpoints,
    totalCheckpointsRecorded,
    createdAtMs: existing?.createdAtMs ?? updatedAtMs,
    updatedAtMs,
    closedAtMs: null,
    originNode: nodeName,
    ...(accountEmail ? { accountEmail } : {}),
    ...(accountEmails.length > 0 ? { accountEmails } : {}),
    ...(chatPlatform ? { chatPlatform } : {}),
    ...(chatTitle ? { chatTitle } : {}),
    ...(conversationUrl ? { conversationUrl } : {}),
    ...(relatedMemoryIds && relatedMemoryIds.length > 0 ? { relatedMemoryIds } : {})
  };

  return {
    record,
    truncatedFields,
    ...(Object.keys(truncationDetails).length > 0 ? { truncationDetails } : {}),
    privateBlocksStripped
  };
}

export function buildClosedSessionRecord(opts: {
  existing: SessionRecord;
  params: SessionCloseParams;
  updatedAtMs: number;
  nodeName: string;
  maxFieldChars: number;
  maxItemChars: number;
  maxCheckpointNoteChars?: number;
  maxCheckpoints: number;
}): {
  record: SessionRecord;
  truncatedFields: string[];
  truncationDetails?: Record<string, SessionFieldTruncation>;
  privateBlocksStripped: number;
} {
  const { existing, params, updatedAtMs, nodeName, maxFieldChars, maxItemChars, maxCheckpointNoteChars, maxCheckpoints } = opts;
  const noteLimit = maxCheckpointNoteChars ?? maxItemChars;
  const truncatedFields: string[] = [];
  const truncationDetails: Record<string, SessionFieldTruncation> = {};
  let privateBlocksStripped = 0;

  const cleanText = (val: string): string => {
    const stripped = stripPrivateTags(val);
    privateBlocksStripped += stripped.strippedCount;
    return stripped.text;
  };

  const checkpoints = [...existing.checkpoints];
  let totalCheckpointsRecorded = existing.totalCheckpointsRecorded ?? checkpoints.length;
  if (params.finalNote && params.finalNote.trim()) {
    const cleanedFinalNote = cleanText(params.finalNote.trim());
    if (cleanedFinalNote) {
      checkpoints.push({
        id: `cp_${updatedAtMs}_${randomBytes(2).toString("hex")}`,
        atMs: updatedAtMs,
        note: clipTextSafe(cleanedFinalNote, noteLimit, "finalNote", truncatedFields, truncationDetails),
        nodeName
      });
      totalCheckpointsRecorded += 1;
      if (checkpoints.length > maxCheckpoints) {
        checkpoints.splice(0, checkpoints.length - maxCheckpoints);
      }
    }
  }

  const record: SessionRecord = {
    ...existing,
    status: "done",
    summary:
      params.summary !== undefined
        ? clipTextSafe(cleanText(params.summary.trim()), maxFieldChars, "summary", truncatedFields, truncationDetails)
        : existing.summary,
    checkpoints,
    totalCheckpointsRecorded,
    updatedAtMs,
    closedAtMs: updatedAtMs,
    originNode: nodeName
  };

  return {
    record,
    truncatedFields,
    ...(Object.keys(truncationDetails).length > 0 ? { truncationDetails } : {}),
    privateBlocksStripped
  };
}

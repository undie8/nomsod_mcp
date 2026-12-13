export type SessionStatus = "active" | "done";

export interface SessionCheckpoint {
  id: string;
  atMs: number;
  note: string;
  nodeName: string;
  accountEmail?: string;
  chatPlatform?: string;
  chatTitle?: string;
}

export interface SessionRecord {
  version: 1;
  sessionId: string;
  title: string;
  status: SessionStatus;
  tags: string[];
  relatedRepos: string[];
  devices: string[];
  accountEmail?: string;
  accountEmails?: string[];
  chatPlatform?: string;
  chatTitle?: string;
  conversationUrl?: string;
  relatedMemoryIds?: string[];
  summary: string;
  currentState: string;
  decisions: string[];
  nextSteps: string[];
  checkpoints: SessionCheckpoint[];
  totalCheckpointsRecorded: number;
  createdAtMs: number;
  updatedAtMs: number;
  closedAtMs: number | null;
  originNode: string;
}

export interface SessionManifestEntry {
  sessionId: string;
  sha256: string;
  bytes: number;
  updatedAtMs: number;
  originNode: string;
  deleted?: boolean;
}

export interface SessionManifest {
  version: 1;
  nodeName: string;
  updatedAtMs: number;
  entries: Record<string, SessionManifestEntry>;
}

export interface SessionListItem {
  sessionId: string;
  title: string;
  status: SessionStatus;
  tags: string[];
  accountEmail?: string;
  accountEmails?: string[];
  chatPlatform?: string;
  chatTitle?: string;
  summaryPreview: string;
  checkpointCount: number;
  estimatedCompactTokens: number;
  estimatedFullTokens: number;
  updatedAtMs: number;
  originNode: string;
  matchScore?: number;
  matchSnippet?: string;
  matchedFields?: string[];
  staleDays?: number;
}

export interface SessionListParams {
  status?: "active" | "done" | "all";
  tag?: string;
  accountEmail?: string;
  chatPlatform?: string;
  repo?: string;
  device?: string;
  query?: string;
  sinceMs?: number;
  untilMs?: number;
  limit?: number;
}

export interface SessionListResult {
  nodeName: string;
  total: number;
  activeCount: number;
  query?: string;
  staleActiveCount?: number;
  staleActiveSessionIds?: string[];
  sessions: SessionListItem[];
}

export interface SessionGetParams {
  sessionId?: string;
  mode?: "compact" | "full";
  checkpointLimit?: number;
  checkpointOffset?: number;
}

export interface SessionGetResult {
  found: boolean;
  mode: "compact" | "full";
  session: SessionRecord | null;
  sha256?: string;
  checkpointsReturned: number;
  checkpointsTotal: number;
  hasMoreCheckpoints: boolean;
  truncatedFields: string[];
}

export interface SessionSaveParams {
  sessionId?: string;
  title?: string;
  tags?: string[];
  addTags?: string[];
  relatedRepos?: string[];
  devices?: string[];
  accountEmail?: string;
  chatPlatform?: string;
  chatTitle?: string;
  conversationUrl?: string;
  relatedMemoryIds?: string[];
  summary?: string;
  currentState?: string;
  decisions?: string[];
  appendDecisions?: string[];
  nextSteps?: string[];
  appendNextSteps?: string[];
  checkpointNote?: string;
  expectedSha256?: string;
  reopen?: boolean;
}

export interface SessionFieldTruncation {
  originalLength: number;
  limit: number;
}

export interface SessionSaveResult {
  ok: true;
  created: boolean;
  sessionId: string;
  title: string;
  status: SessionStatus;
  updatedAtMs: number;
  sha256?: string;
  checkpointCount: number;
  truncatedFields: string[];
  truncationDetails?: Record<string, SessionFieldTruncation>;
  privateBlocksStripped?: number;
  syncedPeers: number;
}

export interface SessionCloseParams {
  sessionId: string;
  summary?: string;
  finalNote?: string;
}

export interface SessionCloseResult {
  ok: true;
  sessionId: string;
  status: "done";
  closedAtMs: number;
  truncatedFields: string[];
  truncationDetails?: Record<string, SessionFieldTruncation>;
  privateBlocksStripped?: number;
  syncedPeers: number;
}

export interface SessionSyncStatus {
  nodeName: string;
  sessionsDir: string;
  totalSessions: number;
  activeSessions: number;
  lastSyncAt: string | null;
  lastSyncPeersReached: number;
  lastSyncApplied: number;
  lastSyncError: string | null;
}

export type SessionStatus = "active" | "done";

export interface SessionCheckpoint {
  id: string;
  atMs: number;
  note: string;
  nodeName: string;
}

export interface SessionRecord {
  version: 1;
  sessionId: string;
  title: string;
  status: SessionStatus;
  tags: string[];
  relatedRepos: string[];
  devices: string[];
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
  summaryPreview: string;
  checkpointCount: number;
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
  query?: string;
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
  checkpointsReturned: number;
  checkpointsTotal: number;
  hasMoreCheckpoints: boolean;
  truncatedFields: string[];
}

export interface SessionSaveParams {
  sessionId?: string;
  title?: string;
  tags?: string[];
  relatedRepos?: string[];
  devices?: string[];
  summary?: string;
  currentState?: string;
  decisions?: string[];
  nextSteps?: string[];
  checkpointNote?: string;
  reopen?: boolean;
}

export interface SessionSaveResult {
  ok: true;
  created: boolean;
  sessionId: string;
  title: string;
  status: SessionStatus;
  updatedAtMs: number;
  checkpointCount: number;
  truncatedFields: string[];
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

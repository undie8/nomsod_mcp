export type MemoryVersionBump = "minor" | "major";
export type MemoryObservationType = "fact" | "decision" | "bugfix" | "gotcha" | "rule_candidate";

export interface MemoryRevisionEntry {
  revision: string;
  title: string;
  category: string;
  tags: string[];
  content: string;
  updatedAtMs: number;
  originNode: string;
  changeNote?: string;
}

export interface MemoryRecord {
  version: 1;
  memoryId: string;
  title: string;
  category: string;
  tags: string[];
  accountEmail?: string;
  chatPlatform?: string;
  sourceSessionId?: string;
  lastVerifiedAtMs?: number;
  expiresAtMs?: number;
  observationType?: MemoryObservationType;
  needsReview?: boolean;
  content: string;
  createdAtMs: number;
  updatedAtMs: number;
  originNode: string;
  revision?: string;
  changeNote?: string;
  history?: MemoryRevisionEntry[];
}

export interface MemoryManifestEntry {
  memoryId: string;
  sha256: string;
  bytes: number;
  updatedAtMs: number;
  originNode: string;
  deleted?: boolean;
}

export interface MemoryManifest {
  version: 1;
  nodeName: string;
  updatedAtMs: number;
  entries: Record<string, MemoryManifestEntry>;
}

export interface MemoryListItem {
  memoryId: string;
  title: string;
  category: string;
  tags: string[];
  revision: string;
  historyCount: number;
  accountEmail?: string;
  chatPlatform?: string;
  sourceSessionId?: string;
  observationType?: MemoryObservationType;
  needsReview?: boolean;
  lastVerifiedAtMs?: number;
  expiresAtMs?: number;
  expired?: boolean;
  preview: string;
  contentChars: number;
  estimatedTokens: number;
  content?: string;
  contentTruncated?: boolean;
  sha256?: string;
  updatedAtMs: number;
  originNode: string;
  matchScore?: number;
  matchSnippet?: string;
  matchedFields?: string[];
}

export interface MemorySearchParams {
  query?: string;
  category?: string;
  tag?: string;
  accountEmail?: string;
  observationType?: MemoryObservationType;
  needsReview?: boolean;
  sinceMs?: number;
  untilMs?: number;
  limit?: number;
  includeContent?: boolean;
}

export interface MemorySearchResult {
  nodeName: string;
  total: number;
  query?: string;
  memories: MemoryListItem[];
}

export interface MemoryGetParams {
  memoryId: string;
  includeHistory?: boolean;
  revision?: string;
}

export interface MemoryGetResult {
  found: boolean;
  memory: MemoryRecord | null;
  sha256?: string;
  historyCount?: number;
  requestedRevision?: MemoryRevisionEntry | null;
}

export interface MemorySaveParams {
  memoryId?: string;
  title: string;
  category?: string;
  tags?: string[];
  accountEmail?: string;
  chatPlatform?: string;
  sourceSessionId?: string;
  lastVerifiedAtMs?: number;
  expiresAtMs?: number;
  observationType?: MemoryObservationType;
  needsReview?: boolean;
  content: string;
  expectedSha256?: string;
  bump?: MemoryVersionBump;
  changeNote?: string;
}

export interface MemorySaveResult {
  ok: true;
  created: boolean;
  memoryId: string;
  title: string;
  category: string;
  revision: string;
  previousRevision?: string;
  historyCount: number;
  updatedAtMs: number;
  sha256: string;
  truncatedFields: string[];
  privateBlocksStripped?: number;
  syncedPeers: number;
  similarMemories?: Array<{ memoryId: string; title: string; score: number }>;
}

export interface MemoryDeleteParams {
  memoryId: string;
}

export interface MemoryDeleteResult {
  ok: true;
  deleted: boolean;
  memoryId: string;
  syncedPeers: number;
}

export interface MemorySyncStatus {
  nodeName: string;
  memoriesDir: string;
  totalMemories: number;
  lastSyncAt: string | null;
  lastSyncPeersReached: number;
  lastSyncApplied: number;
  lastSyncError: string | null;
}

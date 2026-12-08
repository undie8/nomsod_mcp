export interface MemoryRecord {
  version: 1;
  memoryId: string;
  title: string;
  category: string;
  tags: string[];
  content: string;
  createdAtMs: number;
  updatedAtMs: number;
  originNode: string;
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
  preview: string;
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
}

export interface MemoryGetResult {
  found: boolean;
  memory: MemoryRecord | null;
  sha256?: string;
}

export interface MemorySaveParams {
  memoryId?: string;
  title: string;
  category?: string;
  tags?: string[];
  content: string;
  expectedSha256?: string;
}

export interface MemorySaveResult {
  ok: true;
  created: boolean;
  memoryId: string;
  title: string;
  category: string;
  updatedAtMs: number;
  sha256: string;
  truncatedFields: string[];
  syncedPeers: number;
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

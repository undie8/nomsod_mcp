export interface ProfileManifestEntry {
  relativePath: string;
  sha256: string;
  bytes: number;
  updatedAtMs: number;
  originNode: string;
  deleted?: boolean;
}

export interface ProfileManifest {
  version: 1;
  nodeName: string;
  updatedAtMs: number;
  entries: Record<string, ProfileManifestEntry>;
}

export interface GlobalSkillSummary {
  name: string;
  displayName?: string;
  description: string;
  relativePath: string;
  sha256: string;
  updatedAtMs: number;
  files: string[];
}

export interface GlobalPolicyInfo {
  exists: boolean;
  relativePath: string;
  content: string;
  sha256: string;
  bytes: number;
  truncated: boolean;
  updatedAtMs: number | null;
}

export interface ProfileSyncStatus {
  nodeName: string;
  profileDir: string;
  policyExists: boolean;
  skillCount: number;
  entryCount: number;
  lastSyncAt: string | null;
  lastSyncPeersReached: number;
  lastSyncApplied: number;
  lastSyncError: string | null;
}

export interface GlobalContextResult {
  scope: "global";
  nodeName: string;
  profileDir: string;
  policy: GlobalPolicyInfo;
  skills: GlobalSkillSummary[];
  skillsTruncated: boolean;
  sync: ProfileSyncStatus;
  guidance: string;
}

export interface GlobalSkillReadResult {
  name: string;
  file: string;
  relativePath: string;
  content: string;
  sha256: string;
  bytes: number;
  updatedAtMs: number;
  files: string[];
}

export interface GlobalPolicyWriteParams {
  content: string;
  expectedSha256?: string;
}

export interface GlobalPolicyWriteResult {
  ok: true;
  relativePath: string;
  sha256: string;
  bytes: number;
  updatedAtMs: number;
  syncedPeers: number;
}

export interface GlobalSkillWriteParams {
  name: string;
  content: string;
  file?: string;
  expectedSha256?: string;
}

export interface GlobalSkillWriteResult {
  ok: true;
  name: string;
  file: string;
  relativePath: string;
  sha256: string;
  bytes: number;
  updatedAtMs: number;
  syncedPeers: number;
}

export interface GlobalSkillDeleteParams {
  name: string;
  file?: string;
}

export interface GlobalSkillDeleteResult {
  ok: true;
  name: string;
  deletedPaths: string[];
  updatedAtMs: number;
  syncedPeers: number;
}

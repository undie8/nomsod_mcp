export type CoordinationTaskStatus =
  | "pending"
  | "in_progress"
  | "blocked"
  | "needs_review"
  | "done"
  | "failed";

export interface FileLockRecord {
  lockKey: string;
  path: string;
  owner: string;
  sessionId?: string;
  taskId?: string;
  reason?: string;
  acquiredAtMs: number;
  expiresAtMs: number;
}

export interface FileLockAcquireParams {
  path: string;
  owner: string;
  ttlSeconds?: number;
  sessionId?: string;
  taskId?: string;
  reason?: string;
  force?: boolean;
}

export interface FileLockAcquireResult {
  ok: boolean;
  conflict: boolean;
  renewed: boolean;
  lock: FileLockRecord;
}

export interface FileLockReleaseParams {
  path: string;
  owner?: string;
  force?: boolean;
}

export interface FileLockReleaseResult {
  ok: boolean;
  released: boolean;
  lockKey: string;
  conflictOwner?: string;
}

export interface FileLockListParams {
  owner?: string;
  sessionId?: string;
  pathPrefix?: string;
}

export interface FileLockListResult {
  total: number;
  locks: FileLockRecord[];
}

export interface CoordinationTaskRecord {
  taskId: string;
  convoyId?: string;
  title: string;
  status: CoordinationTaskStatus;
  dependsOn: string[];
  assignee?: string;
  sessionId?: string;
  notes?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CoordinationTaskView extends CoordinationTaskRecord {
  ready: boolean;
  blockedBy: string[];
}

export interface CoordinationTaskUpsertParams {
  taskId?: string;
  convoyId?: string;
  title?: string;
  status?: CoordinationTaskStatus;
  dependsOn?: string[];
  assignee?: string;
  sessionId?: string;
  notes?: string;
}

export interface CoordinationTaskUpsertResult {
  ok: true;
  created: boolean;
  task: CoordinationTaskView;
  privateBlocksStripped?: number;
}

export interface CoordinationTaskListParams {
  convoyId?: string;
  status?: CoordinationTaskStatus | "all";
  assignee?: string;
  sessionId?: string;
  readyOnly?: boolean;
  limit?: number;
}

export interface CoordinationTaskListResult {
  total: number;
  readyCount: number;
  blockedCount: number;
  needsReviewCount: number;
  tasks: CoordinationTaskView[];
}

export interface CoordinationTaskDeleteParams {
  taskId: string;
}

export interface CoordinationTaskDeleteResult {
  ok: true;
  deleted: boolean;
  taskId: string;
}

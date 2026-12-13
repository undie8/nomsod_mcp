import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type {
  CoordinationTaskDeleteParams,
  CoordinationTaskDeleteResult,
  CoordinationTaskListParams,
  CoordinationTaskListResult,
  CoordinationTaskRecord,
  CoordinationTaskStatus,
  CoordinationTaskUpsertParams,
  CoordinationTaskUpsertResult,
  CoordinationTaskView,
  FileLockAcquireParams,
  FileLockAcquireResult,
  FileLockListParams,
  FileLockListResult,
  FileLockRecord,
  FileLockReleaseParams,
  FileLockReleaseResult
} from "../shared/coordination-types.js";
import {
  AsyncMutex,
  assertNoSymlinkInside,
  atomicWriteUtf8,
  clampInt,
  clipTextSafe,
  stripPrivateTags
} from "./cluster-sync-utils.js";

const VALID_TASK_STATUSES = new Set<CoordinationTaskStatus>([
  "pending",
  "in_progress",
  "blocked",
  "needs_review",
  "done",
  "failed"
]);

const TASK_ID_RE = /^[a-z0-9][a-z0-9_-]{0,95}$/;
const MAX_LOCKS = 500;
const MAX_TASKS = 1_000;
const DEFAULT_LOCK_TTL_SECONDS = 900; // 15 min
const MIN_LOCK_TTL_SECONDS = 30;
const MAX_LOCK_TTL_SECONDS = 3600; // 60 min

interface PersistedCoordinationState {
  version: 1;
  updatedAtMs: number;
  locks: FileLockRecord[];
  tasks: CoordinationTaskRecord[];
}

export function normalizeLockPath(rawPath: string): { lockKey: string; displayPath: string } {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed || trimmed.length > 512 || /[\0\r\n]/.test(trimmed)) {
    throw new Error("Invalid lock path: must be a non-empty path up to 512 chars without control characters.");
  }
  let normalized = trimmed.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  const driveMatch = normalized.match(/^([A-Za-z]:)(\/.*)?$/);
  if (driveMatch) {
    const drive = driveMatch[1];
    const rest = path.posix.normalize(driveMatch[2] || "/");
    normalized = `${drive}${rest.startsWith("/") ? rest : `/${rest}`}`;
  } else {
    normalized = path.posix.normalize(normalized);
  }
  if (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  const lockKey = normalized.replace(/^([A-Za-z]):\//, (_m, d: string) => `${d.toLowerCase()}:/`).toLowerCase();
  return { lockKey, displayPath: normalized };
}

function validateTaskId(raw: string): string {
  const norm = String(raw || "").trim().toLowerCase();
  if (!TASK_ID_RE.test(norm)) {
    throw new Error(`Invalid taskId "${raw}": must match /^[a-z0-9][a-z0-9_-]{0,95}$/.`);
  }
  return norm;
}

function generateTaskId(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  const rand = randomBytes(3).toString("hex");
  return slug ? `task-${slug}-${rand}` : `task-${rand}`;
}

export class CoordinationStore {
  private readonly stateDir: string;
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly mutex = new AsyncMutex();
  private initialized = false;
  private locks = new Map<string, FileLockRecord>();
  private tasks = new Map<string, CoordinationTaskRecord>();

  constructor(opts: { stateDir: string; now?: () => number }) {
    this.stateDir = path.resolve(opts.stateDir);
    this.filePath = path.join(this.stateDir, "coordination-state.json");
    this.now = opts.now ?? (() => Date.now());
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    await this.mutex.runExclusive(async () => {
      await this.initializeLocked();
    });
  }

  private async initializeLocked(): Promise<void> {
    if (this.initialized) return;
    await fs.mkdir(this.stateDir, { recursive: true });
    await assertNoSymlinkInside(this.filePath, this.stateDir);
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedCoordinationState>;
      if (parsed && parsed.version === 1) {
        const nowMs = this.now();
        if (Array.isArray(parsed.locks)) {
          for (const item of parsed.locks) {
            if (
              item &&
              typeof item.lockKey === "string" &&
              typeof item.path === "string" &&
              typeof item.owner === "string" &&
              typeof item.expiresAtMs === "number" &&
              item.expiresAtMs > nowMs
            ) {
              this.locks.set(item.lockKey, item);
            }
          }
        }
        if (Array.isArray(parsed.tasks)) {
          for (const item of parsed.tasks) {
            if (
              item &&
              typeof item.taskId === "string" &&
              typeof item.title === "string" &&
              VALID_TASK_STATUSES.has(item.status)
            ) {
              this.tasks.set(item.taskId, {
                ...item,
                dependsOn: Array.isArray(item.dependsOn) ? item.dependsOn.map(String) : []
              });
            }
          }
        }
      }
    } catch {
      // Fresh state file
    }
    this.initialized = true;
  }

  private pruneExpiredLocksLocked(nowMs: number): boolean {
    let removed = false;
    for (const [key, lock] of this.locks.entries()) {
      if (lock.expiresAtMs <= nowMs) {
        this.locks.delete(key);
        removed = true;
      }
    }
    return removed;
  }

  private async persistLocked(): Promise<void> {
    const payload: PersistedCoordinationState = {
      version: 1,
      updatedAtMs: this.now(),
      locks: Array.from(this.locks.values()),
      tasks: Array.from(this.tasks.values())
    };
    await assertNoSymlinkInside(this.filePath, this.stateDir);
    await atomicWriteUtf8(this.filePath, JSON.stringify(payload, null, 2) + "\n");
  }

  private hasDependencyCycleLocked(taskId: string, candidateDeps: string[]): boolean {
    const visited = new Set<string>();
    const stack = [...candidateDeps];
    while (stack.length > 0) {
      const curr = stack.pop()!;
      if (curr === taskId) return true;
      if (visited.has(curr)) continue;
      visited.add(curr);
      const node = this.tasks.get(curr);
      if (node) {
        for (const dep of node.dependsOn) stack.push(dep);
      }
    }
    return false;
  }

  private toTaskViewLocked(task: CoordinationTaskRecord): CoordinationTaskView {
    const blockedBy: string[] = [];
    for (const depId of task.dependsOn) {
      const dep = this.tasks.get(depId);
      if (!dep || dep.status !== "done") {
        blockedBy.push(depId);
      }
    }
    const ready = task.status === "pending" && blockedBy.length === 0;
    return {
      ...task,
      dependsOn: [...task.dependsOn],
      ready,
      blockedBy
    };
  }

  async acquireFileLock(params: FileLockAcquireParams): Promise<FileLockAcquireResult> {
    const { lockKey, displayPath } = normalizeLockPath(params.path);
    const owner = clipTextSafe(String(params.owner || "").trim(), 96);
    if (!owner) {
      throw new Error("owner is required to acquire a file lock.");
    }
    const ttlSeconds = clampInt(
      params.ttlSeconds,
      DEFAULT_LOCK_TTL_SECONDS,
      MIN_LOCK_TTL_SECONDS,
      MAX_LOCK_TTL_SECONDS
    );

    return this.mutex.runExclusive(async () => {
      await this.initializeLocked();
      const nowMs = this.now();
      this.pruneExpiredLocksLocked(nowMs);

      const existing = this.locks.get(lockKey);
      if (existing && existing.owner !== owner && params.force !== true) {
        return {
          ok: false,
          conflict: true,
          renewed: false,
          lock: { ...existing }
        };
      }

      if (!existing && this.locks.size >= MAX_LOCKS) {
        throw new Error(`Maximum active file locks (${MAX_LOCKS}) reached.`);
      }

      const reasonClean = params.reason ? clipTextSafe(stripPrivateTags(params.reason).text, 240) : undefined;
      const next: FileLockRecord = {
        lockKey,
        path: displayPath,
        owner,
        ...(params.sessionId?.trim() ? { sessionId: clipTextSafe(params.sessionId.trim(), 96) } : {}),
        ...(params.taskId?.trim() ? { taskId: clipTextSafe(params.taskId.trim(), 96) } : {}),
        ...(reasonClean ? { reason: reasonClean } : {}),
        acquiredAtMs: existing && existing.owner === owner ? existing.acquiredAtMs : nowMs,
        expiresAtMs: nowMs + ttlSeconds * 1000
      };
      this.locks.set(lockKey, next);
      await this.persistLocked();
      return {
        ok: true,
        conflict: false,
        renewed: Boolean(existing && existing.owner === owner),
        lock: { ...next }
      };
    });
  }

  async releaseFileLock(params: FileLockReleaseParams): Promise<FileLockReleaseResult> {
    const { lockKey } = normalizeLockPath(params.path);
    const owner = params.owner?.trim();
    return this.mutex.runExclusive(async () => {
      await this.initializeLocked();
      const nowMs = this.now();
      const pruned = this.pruneExpiredLocksLocked(nowMs);
      const existing = this.locks.get(lockKey);
      if (!existing) {
        if (pruned) await this.persistLocked();
        return { ok: true, released: false, lockKey };
      }
      if (params.force !== true && (!owner || existing.owner !== owner)) {
        return {
          ok: false,
          released: false,
          lockKey,
          conflictOwner: existing.owner
        };
      }
      this.locks.delete(lockKey);
      await this.persistLocked();
      return { ok: true, released: true, lockKey };
    });
  }

  async listFileLocks(params?: FileLockListParams): Promise<FileLockListResult> {
    return this.mutex.runExclusive(async () => {
      await this.initializeLocked();
      const nowMs = this.now();
      if (this.pruneExpiredLocksLocked(nowMs)) {
        await this.persistLocked();
      }
      const ownerFilter = params?.owner?.trim().toLowerCase() || "";
      const sessionFilter = params?.sessionId?.trim().toLowerCase() || "";
      const prefixFilter = params?.pathPrefix ? normalizeLockPath(params.pathPrefix).lockKey : "";

      const locks = Array.from(this.locks.values())
        .filter(lock => {
          if (ownerFilter && lock.owner.toLowerCase() !== ownerFilter) return false;
          if (sessionFilter && (lock.sessionId || "").toLowerCase() !== sessionFilter) return false;
          if (prefixFilter && !lock.lockKey.startsWith(prefixFilter)) return false;
          return true;
        })
        .sort((a, b) => a.acquiredAtMs - b.acquiredAtMs)
        .map(l => ({ ...l }));

      return { total: locks.length, locks };
    });
  }

  async upsertTask(params: CoordinationTaskUpsertParams): Promise<CoordinationTaskUpsertResult> {
    return this.mutex.runExclusive(async () => {
      await this.initializeLocked();
      const nowMs = this.now();
      let privateBlocksStripped = 0;

      const cleanText = (v: string): string => {
        const res = stripPrivateTags(v);
        privateBlocksStripped += res.strippedCount;
        return res.text;
      };

      const existing = params.taskId ? this.tasks.get(validateTaskId(params.taskId)) : undefined;
      const rawTitle = params.title !== undefined ? cleanText(params.title.trim()) : existing?.title || "";
      if (!rawTitle) {
        throw new Error("title is required when creating a coordination task.");
      }

      const taskId = params.taskId ? validateTaskId(params.taskId) : generateTaskId(rawTitle);
      if (!existing && this.tasks.size >= MAX_TASKS) {
        throw new Error(`Maximum coordination tasks (${MAX_TASKS}) reached. Delete completed tasks first.`);
      }

      const status: CoordinationTaskStatus =
        params.status && VALID_TASK_STATUSES.has(params.status)
          ? params.status
          : existing?.status || "pending";

      const dependsOn =
        params.dependsOn !== undefined
          ? Array.from(new Set(params.dependsOn.map(validateTaskId))).slice(0, 32)
          : existing?.dependsOn || [];

      if (dependsOn.includes(taskId) || this.hasDependencyCycleLocked(taskId, dependsOn)) {
        throw new Error(`Circular dependency detected for task "${taskId}".`);
      }

      const convoyId =
        params.convoyId !== undefined
          ? clipTextSafe(params.convoyId.trim(), 96) || undefined
          : existing?.convoyId;
      const assignee =
        params.assignee !== undefined
          ? clipTextSafe(params.assignee.trim(), 96) || undefined
          : existing?.assignee;
      const sessionId =
        params.sessionId !== undefined
          ? clipTextSafe(params.sessionId.trim(), 96) || undefined
          : existing?.sessionId;
      const notes =
        params.notes !== undefined
          ? clipTextSafe(cleanText(params.notes.trim()), 2_000) || undefined
          : existing?.notes;

      const record: CoordinationTaskRecord = {
        taskId,
        ...(convoyId ? { convoyId } : {}),
        title: clipTextSafe(rawTitle, 200),
        status,
        dependsOn,
        ...(assignee ? { assignee } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(notes ? { notes } : {}),
        createdAtMs: existing?.createdAtMs ?? nowMs,
        updatedAtMs: nowMs
      };

      this.tasks.set(taskId, record);
      await this.persistLocked();

      return {
        ok: true,
        created: !existing,
        task: this.toTaskViewLocked(record),
        ...(privateBlocksStripped > 0 ? { privateBlocksStripped } : {})
      };
    });
  }

  async listTasks(params?: CoordinationTaskListParams): Promise<CoordinationTaskListResult> {
    return this.mutex.runExclusive(async () => {
      await this.initializeLocked();
      const convoyFilter = params?.convoyId?.trim().toLowerCase() || "";
      const statusFilter = params?.status || "all";
      const assigneeFilter = params?.assignee?.trim().toLowerCase() || "";
      const sessionFilter = params?.sessionId?.trim().toLowerCase() || "";
      const readyOnly = params?.readyOnly === true;
      const limit = clampInt(params?.limit, 50, 1, 200);

      const allViews = Array.from(this.tasks.values())
        .map(t => this.toTaskViewLocked(t))
        .filter(t => {
          if (convoyFilter && (t.convoyId || "").toLowerCase() !== convoyFilter) return false;
          if (statusFilter !== "all" && t.status !== statusFilter) return false;
          if (assigneeFilter && (t.assignee || "").toLowerCase() !== assigneeFilter) return false;
          if (sessionFilter && (t.sessionId || "").toLowerCase() !== sessionFilter) return false;
          if (readyOnly && !t.ready) return false;
          return true;
        })
        .sort((a, b) => b.updatedAtMs - a.updatedAtMs);

      return {
        total: allViews.length,
        readyCount: allViews.filter(t => t.ready).length,
        blockedCount: allViews.filter(t => t.blockedBy.length > 0 && t.status !== "done").length,
        needsReviewCount: allViews.filter(t => t.status === "needs_review").length,
        tasks: allViews.slice(0, limit)
      };
    });
  }

  async deleteTask(params: CoordinationTaskDeleteParams): Promise<CoordinationTaskDeleteResult> {
    const taskId = validateTaskId(params.taskId);
    return this.mutex.runExclusive(async () => {
      await this.initializeLocked();
      const deleted = this.tasks.delete(taskId);
      if (deleted) {
        await this.persistLocked();
      }
      return { ok: true, deleted, taskId };
    });
  }
}

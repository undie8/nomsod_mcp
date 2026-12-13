import { promises as fs } from "node:fs";
import path from "node:path";
import {
  MINI_CLUSTER_ID_HEX_RE,
  MINI_DEFAULT_IDLE_EVICT_MS,
  MINI_DEFAULT_MAX_CONCURRENT_EXPORTS,
  MINI_DEFAULT_MAX_EXPORTS_PER_CLUSTER,
  MINI_DEFAULT_MAX_HOT_TENANTS
} from "../shared/mini-types.js";
import { assertNoSymlinkEscape, resolveContainedTenantPath } from "./storage-quota.js";

export interface TenantLease<TBundle> {
  readonly clusterId: string;
  readonly rootDir: string;
  readonly bundle: TBundle;
  release(): void;
}

export interface ExportSlotLease {
  readonly clusterId: string;
  readonly rootDir: string;
  release(): void;
}

export interface TenantEntrySnapshot {
  clusterId: string;
  pinCount: number;
  lastAccessAtMs: number;
  activeExports: number;
}

export interface TenantManagerOptions<TBundle> {
  tenantsRoot: string;
  maxHotTenants?: number;
  idleEvictMs?: number;
  maxConcurrentExports?: number;
  maxExportsPerCluster?: number;
  ensureDir?: boolean;
  openBundle: (clusterId: string, rootDir: string) => Promise<TBundle> | TBundle;
  closeBundle?: (clusterId: string, bundle: TBundle) => Promise<void> | void;
  now?: () => number;
}

interface HotTenantEntry<TBundle> {
  clusterId: string;
  rootDir: string;
  bundle: TBundle;
  pinCount: number;
  lastAccessAtMs: number;
}

export class MiniTenantManagerError extends Error {
  readonly code: string;
  readonly httpStatus: 400 | 403 | 429 | 503;

  constructor(code: string, message: string, httpStatus: 400 | 403 | 429 | 503) {
    super(message);
    this.name = "MiniTenantManagerError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

/**
 * Lazy per-tenant LRU store cache with strict pinning (`pinCount === 0` required before
 * eviction), single-flight cold loading, symlink containment, and streaming export slot caps.
 */
export class TenantManager<TBundle> {
  private readonly tenantsRoot: string;
  private readonly maxHotTenants: number;
  private readonly idleEvictMs: number;
  private readonly maxConcurrentExports: number;
  private readonly maxExportsPerCluster: number;
  private readonly ensureDir: boolean;
  private readonly openBundle: (clusterId: string, rootDir: string) => Promise<TBundle> | TBundle;
  private readonly closeBundle?: (clusterId: string, bundle: TBundle) => Promise<void> | void;
  private readonly now: () => number;

  private readonly cache = new Map<string, HotTenantEntry<TBundle>>();
  private readonly inflightLoads = new Map<string, Promise<HotTenantEntry<TBundle>>>();
  private readonly closingPromises = new Map<string, Promise<void>>();
  private readonly exportsByCluster = new Map<string, number>();
  private totalActiveExports = 0;
  private overflowEvictionRunning = false;
  private closed = false;

  constructor(options: TenantManagerOptions<TBundle>) {
    this.tenantsRoot = path.resolve(options.tenantsRoot);
    this.maxHotTenants = Math.max(1, options.maxHotTenants ?? MINI_DEFAULT_MAX_HOT_TENANTS);
    this.idleEvictMs = Math.max(1_000, options.idleEvictMs ?? MINI_DEFAULT_IDLE_EVICT_MS);
    this.maxConcurrentExports = Math.max(
      1,
      options.maxConcurrentExports ?? MINI_DEFAULT_MAX_CONCURRENT_EXPORTS
    );
    this.maxExportsPerCluster = Math.max(
      1,
      options.maxExportsPerCluster ?? MINI_DEFAULT_MAX_EXPORTS_PER_CLUSTER
    );
    this.ensureDir = options.ensureDir ?? true;
    this.openBundle = options.openBundle;
    this.closeBundle = options.closeBundle;
    this.now = options.now ?? (() => Date.now());
  }

  async acquire(clusterId: string): Promise<TenantLease<TBundle>> {
    if (!MINI_CLUSTER_ID_HEX_RE.test(clusterId)) {
      throw new MiniTenantManagerError("invalid_cluster_id", `Invalid clusterId: ${clusterId}`, 400);
    }
    if (this.closed) {
      throw new MiniTenantManagerError("tenant_manager_closed", "Tenant manager is shutting down", 503);
    }

    while (this.closingPromises.has(clusterId)) {
      await this.closingPromises.get(clusterId);
      if (this.closed) {
        throw new MiniTenantManagerError("tenant_manager_closed", "Tenant manager is shutting down", 503);
      }
    }

    let entry = this.cache.get(clusterId);
    if (!entry) {
      let pending = this.inflightLoads.get(clusterId);
      if (!pending) {
        pending = this.loadEntry(clusterId);
        this.inflightLoads.set(clusterId, pending);
      }
      try {
        entry = await pending;
      } catch (err) {
        if (this.inflightLoads.get(clusterId) === pending) {
          this.inflightLoads.delete(clusterId);
        }
        throw err;
      }
      if (this.closed) {
        if (this.inflightLoads.get(clusterId) === pending) {
          this.inflightLoads.delete(clusterId);
        }
        throw new MiniTenantManagerError("tenant_manager_closed", "Tenant manager is shutting down", 503);
      }
      entry.pinCount += 1;
      if (this.inflightLoads.get(clusterId) === pending) {
        this.inflightLoads.delete(clusterId);
      }
    } else {
      entry.pinCount += 1;
    }

    entry.lastAccessAtMs = this.now();
    this.touchLru(entry);
    void this.evictOverflowUnpinned(clusterId).catch(() => undefined);

    let released = false;
    const targetEntry = entry;
    return {
      clusterId: targetEntry.clusterId,
      rootDir: targetEntry.rootDir,
      bundle: targetEntry.bundle,
      release: (): void => {
        if (released) return;
        released = true;
        targetEntry.pinCount = Math.max(0, targetEntry.pinCount - 1);
        targetEntry.lastAccessAtMs = this.now();
      }
    };
  }

  async withTenant<TResult>(
    clusterId: string,
    fn: (lease: TenantLease<TBundle>) => Promise<TResult>
  ): Promise<TResult> {
    const lease = await this.acquire(clusterId);
    try {
      return await fn(lease);
    } finally {
      lease.release();
    }
  }

  async acquireExportSlot(clusterId: string): Promise<ExportSlotLease> {
    if (!MINI_CLUSTER_ID_HEX_RE.test(clusterId)) {
      throw new MiniTenantManagerError("invalid_cluster_id", `Invalid clusterId: ${clusterId}`, 400);
    }
    const perCluster = this.exportsByCluster.get(clusterId) ?? 0;
    if (perCluster >= this.maxExportsPerCluster) {
      throw new MiniTenantManagerError(
        "cluster_export_in_progress",
        `An export is already running for cluster ${clusterId}`,
        429
      );
    }
    if (this.totalActiveExports >= this.maxConcurrentExports) {
      throw new MiniTenantManagerError(
        "global_export_capacity_reached",
        "Maximum concurrent exports reached; try again shortly",
        503
      );
    }

    // Reserve synchronously before awaiting acquire to prevent concurrent slot overshoot.
    this.exportsByCluster.set(clusterId, perCluster + 1);
    this.totalActiveExports += 1;

    let tenantLease: TenantLease<TBundle>;
    try {
      tenantLease = await this.acquire(clusterId);
    } catch (err) {
      this.decrementExportCounters(clusterId);
      throw err;
    }

    let released = false;
    return {
      clusterId: tenantLease.clusterId,
      rootDir: tenantLease.rootDir,
      release: (): void => {
        if (released) return;
        released = true;
        tenantLease.release();
        this.decrementExportCounters(clusterId);
      }
    };
  }

  async evictIdle(nowMs = this.now()): Promise<string[]> {
    const evicted: string[] = [];
    for (const [clusterId, entry] of Array.from(this.cache.entries())) {
      if (entry.pinCount > 0 || this.inflightLoads.has(clusterId)) continue;
      if (nowMs - entry.lastAccessAtMs < this.idleEvictMs) continue;
      this.cache.delete(clusterId);
      evicted.push(clusterId);
      await this.closeEntryTracked(clusterId, entry.bundle);
    }
    return evicted;
  }

  async evictUnpinned(clusterId: string): Promise<boolean> {
    const entry = this.cache.get(clusterId);
    if (!entry || entry.pinCount > 0 || this.inflightLoads.has(clusterId)) return false;
    this.cache.delete(clusterId);
    await this.closeEntryTracked(clusterId, entry.bundle);
    return true;
  }

  getEntryState(clusterId: string): TenantEntrySnapshot | null {
    const entry = this.cache.get(clusterId);
    if (!entry) return null;
    return {
      clusterId: entry.clusterId,
      pinCount: entry.pinCount,
      lastAccessAtMs: entry.lastAccessAtMs,
      activeExports: this.exportsByCluster.get(clusterId) ?? 0
    };
  }

  getHotCount(): number {
    return this.cache.size;
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    const inflight = Array.from(this.inflightLoads.values());
    if (inflight.length > 0) {
      await Promise.allSettled(inflight);
    }
    const entries = Array.from(this.cache.values());
    this.cache.clear();
    this.exportsByCluster.clear();
    this.totalActiveExports = 0;
    for (const entry of entries) {
      await this.closeEntryTracked(entry.clusterId, entry.bundle);
    }
    const pendingCloses = Array.from(this.closingPromises.values());
    if (pendingCloses.length > 0) {
      await Promise.allSettled(pendingCloses);
    }
  }

  private async closeEntryTracked(clusterId: string, bundle: TBundle): Promise<void> {
    if (!this.closeBundle) return;
    const run = Promise.resolve(this.closeBundle(clusterId, bundle)).catch(() => undefined);
    this.closingPromises.set(clusterId, run);
    try {
      await run;
    } finally {
      if (this.closingPromises.get(clusterId) === run) {
        this.closingPromises.delete(clusterId);
      }
    }
  }

  private async loadEntry(clusterId: string): Promise<HotTenantEntry<TBundle>> {
    const rootDir = resolveContainedTenantPath(this.tenantsRoot, clusterId);
    await assertNoSymlinkEscape(this.tenantsRoot, rootDir);
    if (this.ensureDir) {
      await fs.mkdir(rootDir, { recursive: true, mode: 0o700 });
      await assertNoSymlinkEscape(this.tenantsRoot, rootDir);
    }
    const bundle = await this.openBundle(clusterId, rootDir);
    const entry: HotTenantEntry<TBundle> = {
      clusterId,
      rootDir,
      bundle,
      pinCount: 0,
      lastAccessAtMs: this.now()
    };
    this.cache.set(clusterId, entry);
    return entry;
  }

  private touchLru(entry: HotTenantEntry<TBundle>): void {
    this.cache.delete(entry.clusterId);
    this.cache.set(entry.clusterId, entry);
  }

  private async evictOverflowUnpinned(protectedClusterId: string): Promise<void> {
    if (this.overflowEvictionRunning) return;
    if (this.cache.size <= this.maxHotTenants) return;
    this.overflowEvictionRunning = true;
    try {
      for (const [clusterId, entry] of Array.from(this.cache.entries())) {
        if (this.cache.size <= this.maxHotTenants) break;
        if (clusterId === protectedClusterId) continue;
        if (entry.pinCount > 0 || this.inflightLoads.has(clusterId)) continue;
        this.cache.delete(clusterId);
        await this.closeEntryTracked(clusterId, entry.bundle);
      }
    } finally {
      this.overflowEvictionRunning = false;
    }
  }

  private decrementExportCounters(clusterId: string): void {
    this.totalActiveExports = Math.max(0, this.totalActiveExports - 1);
    const next = (this.exportsByCluster.get(clusterId) ?? 1) - 1;
    if (next <= 0) {
      this.exportsByCluster.delete(clusterId);
    } else {
      this.exportsByCluster.set(clusterId, next);
    }
  }
}

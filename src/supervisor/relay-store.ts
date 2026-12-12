import { promises as fs } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { URL } from "node:url";
import {
  normalizeRelayEvents,
  validateRelayId,
  type RelayDeliveryResult,
  type RelayDeliveryRuntimeState,
  type RelayEventType,
  type RelayListItem,
  type RelayManifest,
  type RelayManifestEntry,
  type RelayMessagePayload,
  type RelayRecord,
  type RelaySaveParams,
  type RelaySendParams,
  type RelaySendResult,
  type RelaySyncStatus
} from "../shared/relay-types.js";
import type { SessionRecord } from "../shared/session-types.js";
import {
  AsyncMutex,
  assertNoSymlinkInside,
  atomicWriteUtf8,
  isConfirmedMissing,
  isWindowsReservedSegment,
  nullProtoRecord,
  readBoundedUtf8File,
  safeUnlink,
  sha256Utf8
} from "./cluster-sync-utils.js";
import {
  DEFAULT_DELIVERY_TIMEOUT_MS,
  ENV_PLACEHOLDER_TEST_RE,
  assertSafeRelayUrl,
  assertSafeRelayUrlResolved,
  deliverRelayToRecord,
  getBlockedNomsodPorts,
  sanitizeStringMap,
  sanitizeTags,
  sendPinnedRelayHttp,
  validateRelayConfig,
  validateTelegramApiBaseUrl,
  type PinnedRelayAddress,
  type RelayDnsLookup
} from "./relay-http.js";
import {
  notifyRelayPeers,
  pullRelaysFromPeer,
  serveRelayPeerHttp,
  type RelayPeerSyncContext
} from "./relay-peer-sync.js";

export {
  assertSafeRelayUrl,
  assertSafeRelayUrlResolved,
  getBlockedNomsodPorts,
  sendPinnedRelayHttp,
  validateTelegramApiBaseUrl,
  type PinnedRelayAddress,
  type RelayDnsLookup
};

export type RelayPeerProvider = () => Promise<string[]>;

export interface ClusterRelayStoreOptions {
  rootDir: string;
  nodeName: string;
  clusterId?: string;
  clusterKey?: string;
  storeDir?: string;
  publicBaseUrl?: string;
  resolvePeers?: RelayPeerProvider;
  syncIntervalMs?: number;
  now?: () => number;
  log?: (level: "info" | "warn", message: string) => void;
  fetchImpl?: typeof fetch;
  lookupHost?: RelayDnsLookup;
}

const MANIFEST_FILENAME = ".relays-manifest.json";
const MAX_RECORD_BYTES = 64 * 1024;
const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_RELAYS = 50;
const MAX_MANIFEST_ENTRIES = 500;
const TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export class ClusterRelayStore {
  private readonly storeDir: string;
  private readonly nodeName: string;
  private readonly clusterId: string;
  private readonly clusterKey: string;
  private readonly publicBaseUrl: string;
  private readonly resolvePeers?: RelayPeerProvider;
  private readonly syncIntervalMs: number;
  private readonly now: () => number;
  private readonly log: (level: "info" | "warn", message: string) => void;
  private readonly fetchImpl: typeof fetch;
  private readonly hasCustomFetch: boolean;
  private readonly lookupHost?: RelayDnsLookup;
  private readonly mutex = new AsyncMutex();

  private manifest: RelayManifest;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private syncInFlight: Promise<{ peersReached: number; applied: number }> | undefined;
  private syncPending = false;
  private lastSyncAt: string | null = null;
  private lastSyncPeersReached = 0;
  private lastSyncApplied = 0;
  private lastSyncError: string | null = null;
  private totalRelays = 0;
  private enabledRelays = 0;
  private readonly runtimeDelivery = new Map<string, RelayDeliveryRuntimeState>();

  constructor(options: ClusterRelayStoreOptions) {
    this.storeDir = options.storeDir || path.join(options.rootDir, "data", "relays");
    this.nodeName = (options.nodeName || "node").trim() || "node";
    this.clusterId = (options.clusterId || "").trim();
    this.clusterKey = (options.clusterKey || "").trim();
    this.publicBaseUrl = (options.publicBaseUrl || "").trim().replace(/\/+$/, "");
    this.resolvePeers = options.resolvePeers;
    this.syncIntervalMs = Math.max(5_000, options.syncIntervalMs ?? 30_000);
    this.now = options.now || (() => Date.now());
    this.log =
      options.log ||
      ((level, msg) => {
        if (level === "warn") console.warn(`[relay] ${msg}`);
        else console.log(`[relay] ${msg}`);
      });
    this.hasCustomFetch = Boolean(options.fetchImpl);
    this.fetchImpl = options.fetchImpl || fetch;
    this.lookupHost = options.lookupHost;
    this.manifest = {
      version: 1,
      nodeName: this.nodeName,
      updatedAtMs: 0,
      entries: nullProtoRecord<RelayManifestEntry>()
    };
  }

  getStoreDir(): string {
    return this.storeDir;
  }

  private manifestPath(): string {
    return path.join(this.storeDir, MANIFEST_FILENAME);
  }

  private recordPath(id: string): string {
    const valid = validateRelayId(id);
    if (isWindowsReservedSegment(valid)) {
      throw new Error(`Reserved relay id "${id}"`);
    }
    return path.join(this.storeDir, `${valid}.json`);
  }

  private countActiveRelaysLocked(): number {
    let count = 0;
    for (const entry of Object.values(this.manifest.entries)) {
      if (!entry.deleted) count += 1;
    }
    return count;
  }

  private getDeliveryState(id: string): RelayDeliveryRuntimeState {
    return (
      this.runtimeDelivery.get(id) || {
        deliveryCount: 0,
        lastDeliveredAtMs: null,
        lastError: null
      }
    );
  }

  private recordDeliveryOutcome(id: string, ok: boolean, atMs: number, error?: string): void {
    const prev = this.getDeliveryState(id);
    this.runtimeDelivery.set(id, {
      deliveryCount: ok ? prev.deliveryCount + 1 : prev.deliveryCount,
      lastDeliveredAtMs: ok ? atMs : prev.lastDeliveredAtMs,
      lastError: ok ? null : (error || "Delivery failed")
    });
  }

  private peerSyncContext(): RelayPeerSyncContext {
    return {
      storeDir: this.storeDir,
      nodeName: this.nodeName,
      clusterId: this.clusterId,
      clusterKey: this.clusterKey,
      mutex: this.mutex,
      resolvePeers: this.resolvePeers,
      isStopped: () => this.stopped,
      now: this.now,
      log: this.log,
      getManifest: () => this.manifest,
      recordPath: (id) => this.recordPath(id),
      countActiveRelaysLocked: () => this.countActiveRelaysLocked(),
      saveManifestLocked: () => this.saveManifestLocked(),
      reconcileLocalFilesLocked: () => this.reconcileLocalFilesLocked(),
      deleteRuntimeDelivery: (id) => {
        this.runtimeDelivery.delete(id);
      },
      triggerSyncWithPeers: () => {
        void this.syncWithPeers().catch(() => {});
      },
      maxRecordBytes: MAX_RECORD_BYTES,
      maxManifestBytes: MAX_MANIFEST_BYTES,
      maxManifestEntries: MAX_MANIFEST_ENTRIES,
      maxRelays: MAX_RELAYS,
      tombstoneRetentionMs: TOMBSTONE_RETENTION_MS
    };
  }

  async initialize(): Promise<void> {
    await this.mutex.runExclusive(async () => {
      await fs.mkdir(this.storeDir, { recursive: true, mode: 0o700 });
      await this.loadManifestLocked();
      await this.reconcileLocalFilesLocked();
    });
  }

  start(): void {
    this.stopped = false;
    if (this.timer || !this.resolvePeers) return;
    this.timer = setInterval(() => {
      if (this.stopped) return;
      void this.syncWithPeers().catch(err => {
        this.lastSyncError = err instanceof Error ? err.message : String(err);
      });
    }, this.syncIntervalMs);
    this.timer.unref?.();
    void this.syncWithPeers().catch(() => {});
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.syncInFlight) {
      await this.syncInFlight.catch(() => undefined);
    }
  }

  status(): RelaySyncStatus {
    return {
      nodeName: this.nodeName,
      storeDir: this.storeDir,
      totalRelays: this.totalRelays,
      enabledRelays: this.enabledRelays,
      lastSyncAt: this.lastSyncAt,
      lastSyncPeersReached: this.lastSyncPeersReached,
      lastSyncApplied: this.lastSyncApplied,
      lastSyncError: this.lastSyncError
    };
  }

  private async loadManifestLocked(): Promise<void> {
    try {
      const raw = await readBoundedUtf8File(this.manifestPath(), this.storeDir, MAX_MANIFEST_BYTES);
      const parsed = JSON.parse(raw) as Partial<RelayManifest>;
      if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === "object") {
        const clean = nullProtoRecord<RelayManifestEntry>();
        for (const [key, entry] of Object.entries(parsed.entries)) {
          if (!entry || typeof entry !== "object") continue;
          try {
            const id = validateRelayId(key);
            clean[id] = {
              id,
              sha256: typeof entry.sha256 === "string" ? entry.sha256 : "",
              bytes: typeof entry.bytes === "number" ? entry.bytes : 0,
              updatedAtMs: typeof entry.updatedAtMs === "number" ? entry.updatedAtMs : 0,
              originNode: typeof entry.originNode === "string" ? entry.originNode : this.nodeName,
              ...(entry.deleted ? { deleted: true } : {})
            };
          } catch {
            // Skip invalid manifest keys
          }
        }
        this.manifest = {
          version: 1,
          nodeName: this.nodeName,
          updatedAtMs: typeof parsed.updatedAtMs === "number" ? parsed.updatedAtMs : 0,
          entries: clean
        };
      }
    } catch {
      this.manifest = {
        version: 1,
        nodeName: this.nodeName,
        updatedAtMs: 0,
        entries: nullProtoRecord<RelayManifestEntry>()
      };
    }
  }

  private async saveManifestLocked(): Promise<void> {
    this.pruneTombstonesLocked();
    const manifestFile = this.manifestPath();
    await assertNoSymlinkInside(manifestFile, this.storeDir);
    await atomicWriteUtf8(manifestFile, `${JSON.stringify(this.manifest, null, 2)}\n`);
  }

  private pruneTombstonesLocked(): boolean {
    const cutoff = this.now() - TOMBSTONE_RETENTION_MS;
    let pruned = false;
    for (const [id, entry] of Object.entries(this.manifest.entries)) {
      if (entry.deleted && entry.updatedAtMs < cutoff) {
        delete this.manifest.entries[id];
        pruned = true;
      }
    }
    return pruned;
  }

  private async reconcileLocalFilesLocked(): Promise<void> {
    let entries: string[] = [];
    try {
      entries = await fs.readdir(this.storeDir);
    } catch {
      return;
    }
    let changed = false;
    const diskIds = new Set<string>();
    let total = 0;
    let enabled = 0;
    const nowMs = this.now();

    for (const filename of entries) {
      if (!filename.endsWith(".json") || filename === MANIFEST_FILENAME) continue;
      const rawId = filename.slice(0, -5);
      let id: string;
      try {
        id = validateRelayId(rawId);
      } catch {
        continue;
      }
      const filePath = path.join(this.storeDir, filename);
      try {
        await assertNoSymlinkInside(filePath, this.storeDir);
        const raw = await readBoundedUtf8File(filePath, this.storeDir, MAX_RECORD_BYTES);
        const parsed = JSON.parse(raw) as RelayRecord;
        if (!parsed || parsed.version !== 1 || parsed.id !== id) continue;
        const existing = Object.hasOwn(this.manifest.entries, id)
          ? this.manifest.entries[id]
          : undefined;
        if (existing?.deleted) {
          let recordUpdatedAtMs =
            typeof parsed.updatedAtMs === "number" && Number.isFinite(parsed.updatedAtMs)
              ? parsed.updatedAtMs
              : undefined;
          if (recordUpdatedAtMs === undefined) {
            const st = await fs.lstat(filePath).catch(() => null);
            recordUpdatedAtMs = st ? Math.round(st.mtimeMs) : 0;
          }
          if (recordUpdatedAtMs <= existing.updatedAtMs) {
            await safeUnlink(filePath).catch(() => undefined);
            this.runtimeDelivery.delete(id);
            continue;
          }
        }
        diskIds.add(id);
        total += 1;
        if (parsed.enabled) enabled += 1;
        const sha = sha256Utf8(raw);
        const bytes = Buffer.byteLength(raw, "utf8");
        if (!existing || existing.deleted || existing.sha256 !== sha) {
          const updatedAtMs = existing
            ? Math.max(nowMs, existing.updatedAtMs + 1)
            : (parsed.updatedAtMs || nowMs);
          this.manifest.entries[id] = {
            id,
            sha256: sha,
            bytes,
            updatedAtMs,
            originNode: parsed.originNode || this.nodeName
          };
          this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, updatedAtMs);
          changed = true;
        }
      } catch {
        // Skip corrupt file
      }
    }

    for (const [id, entry] of Object.entries(this.manifest.entries)) {
      if (!entry.deleted && !diskIds.has(id)) {
        if (!(await isConfirmedMissing(this.recordPath(id)))) continue;
        const updatedAtMs = Math.max(nowMs, entry.updatedAtMs + 1);
        this.manifest.entries[id] = {
          id,
          sha256: "",
          bytes: 0,
          updatedAtMs,
          originNode: this.nodeName,
          deleted: true
        };
        this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, updatedAtMs);
        changed = true;
      }
    }

    if (this.pruneTombstonesLocked()) {
      changed = true;
    }

    this.totalRelays = total;
    this.enabledRelays = enabled;
    if (changed) {
      await this.saveManifestLocked();
    }
  }

  private async readRecord(id: string): Promise<RelayRecord | null> {
    const filePath = this.recordPath(id);
    try {
      await assertNoSymlinkInside(filePath, this.storeDir);
      const raw = await readBoundedUtf8File(filePath, this.storeDir, MAX_RECORD_BYTES);
      const parsed = JSON.parse(raw) as RelayRecord;
      if (!parsed || parsed.version !== 1) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  async list(): Promise<RelayListItem[]> {
    const records: RelayListItem[] = [];
    for (const [id, entry] of Object.entries(this.manifest.entries)) {
      if (entry.deleted) continue;
      const rec = await this.readRecord(id);
      if (rec) {
        records.push({
          ...rec,
          delivery: this.getDeliveryState(rec.id)
        });
      }
    }
    records.sort((a, b) => a.id.localeCompare(b.id));
    this.totalRelays = records.length;
    this.enabledRelays = records.filter(r => r.enabled).length;
    return records;
  }

  async get(id: string): Promise<RelayRecord | null> {
    const validId = validateRelayId(id);
    const entry = this.manifest.entries[validId];
    if (entry?.deleted) return null;
    return this.readRecord(validId);
  }

  async save(params: RelaySaveParams): Promise<{
    ok: true;
    created: boolean;
    record: RelayRecord;
    syncedPeers: number;
  }> {
    const id = validateRelayId(params.id);
    const provider = params.provider;
    const rawConfig = sanitizeStringMap(params.config, 30);
    const providedHeaders =
      params.headers === undefined ? undefined : sanitizeStringMap(params.headers, 30);
    const config = validateRelayConfig(provider, rawConfig, providedHeaders);

    if (provider === "webhook" && config.url && !ENV_PLACEHOLDER_TEST_RE.test(config.url)) {
      await assertSafeRelayUrlResolved(
        config.url,
        "webhook",
        this.lookupHost,
        this.hasCustomFetch
      );
    } else if (provider === "telegram" && config.apiBaseUrl && !ENV_PLACEHOLDER_TEST_RE.test(config.apiBaseUrl)) {
      await assertSafeRelayUrlResolved(
        config.apiBaseUrl,
        "Telegram apiBaseUrl",
        this.lookupHost,
        this.hasCustomFetch
      );
    }

    let created = false;
    let saved!: RelayRecord;

    await this.mutex.runExclusive(async () => {
      const existing = await this.readRecord(id);
      const existingEntry = Object.hasOwn(this.manifest.entries, id)
        ? this.manifest.entries[id]
        : undefined;
      if (!existing && this.countActiveRelaysLocked() >= MAX_RELAYS) {
        throw new Error(`Maximum of ${MAX_RELAYS} relays reached.`);
      }
      created = !existing;
      const nowMs = Math.max(this.now(), (existingEntry?.updatedAtMs ?? 0) + 1);
      const nextHeaders =
        params.headers === undefined ? existing?.headers : providedHeaders;
      saved = {
        version: 1,
        id,
        name: (params.name ?? existing?.name ?? id).trim().slice(0, 120) || id,
        description: (params.description ?? existing?.description ?? "").trim().slice(0, 400),
        provider,
        enabled: params.enabled ?? existing?.enabled ?? true,
        events: normalizeRelayEvents(params.events ?? existing?.events, ["session.close"]),
        config,
        ...(nextHeaders ? { headers: nextHeaders } : {}),
        tags: params.tags ? sanitizeTags(params.tags) : (existing?.tags ?? []),
        originNode: this.nodeName,
        createdAtMs: existing?.createdAtMs ?? nowMs,
        updatedAtMs: nowMs
      };
      const serialized = `${JSON.stringify(saved, null, 2)}\n`;
      const bytes = Buffer.byteLength(serialized, "utf8");
      if (bytes > MAX_RECORD_BYTES) {
        throw new Error(`Relay record exceeds ${MAX_RECORD_BYTES} bytes.`);
      }
      const filePath = this.recordPath(id);
      await assertNoSymlinkInside(filePath, this.storeDir);
      await atomicWriteUtf8(filePath, serialized);
      this.manifest.entries[id] = {
        id,
        sha256: sha256Utf8(serialized),
        bytes,
        updatedAtMs: nowMs,
        originNode: this.nodeName
      };
      this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, nowMs);
      await this.saveManifestLocked();
      await this.reconcileLocalFilesLocked();
    });

    const syncedPeers = await this.notifyPeers();
    return { ok: true, created, record: saved, syncedPeers };
  }

  async setEnabled(id: string, enabled: boolean): Promise<{
    ok: true;
    record: RelayRecord;
    syncedPeers: number;
  }> {
    const validId = validateRelayId(id);
    let updated!: RelayRecord;

    await this.mutex.runExclusive(async () => {
      const existing = await this.readRecord(validId);
      if (!existing) {
        throw new Error(`Relay not found: ${validId}`);
      }
      const existingEntry = Object.hasOwn(this.manifest.entries, validId)
        ? this.manifest.entries[validId]
        : undefined;
      const nowMs = Math.max(this.now(), (existingEntry?.updatedAtMs ?? existing.updatedAtMs ?? 0) + 1);
      updated = {
        ...existing,
        enabled,
        originNode: this.nodeName,
        updatedAtMs: nowMs
      };
      const serialized = `${JSON.stringify(updated, null, 2)}\n`;
      const filePath = this.recordPath(validId);
      await assertNoSymlinkInside(filePath, this.storeDir);
      await atomicWriteUtf8(filePath, serialized);
      this.manifest.entries[validId] = {
        id: validId,
        sha256: sha256Utf8(serialized),
        bytes: Buffer.byteLength(serialized, "utf8"),
        updatedAtMs: nowMs,
        originNode: this.nodeName
      };
      this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, nowMs);
      await this.saveManifestLocked();
      await this.reconcileLocalFilesLocked();
    });

    const syncedPeers = await this.notifyPeers();
    return { ok: true, record: updated, syncedPeers };
  }

  async delete(id: string): Promise<{
    ok: true;
    id: string;
    deleted: boolean;
    syncedPeers: number;
  }> {
    const validId = validateRelayId(id);
    let existed = false;

    await this.mutex.runExclusive(async () => {
      const filePath = this.recordPath(validId);
      const existing = await this.readRecord(validId);
      const existingEntry = Object.hasOwn(this.manifest.entries, validId)
        ? this.manifest.entries[validId]
        : undefined;
      existed = Boolean(existing);
      await assertNoSymlinkInside(filePath, this.storeDir);
      await safeUnlink(filePath);
      this.runtimeDelivery.delete(validId);
      const nowMs = Math.max(this.now(), (existingEntry?.updatedAtMs ?? 0) + 1);
      this.manifest.entries[validId] = {
        id: validId,
        sha256: "",
        bytes: 0,
        updatedAtMs: nowMs,
        originNode: this.nodeName,
        deleted: true
      };
      this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, nowMs);
      await this.saveManifestLocked();
      await this.reconcileLocalFilesLocked();
    });

    const syncedPeers = await this.notifyPeers();
    return { ok: true, id: validId, deleted: existed, syncedPeers };
  }

  async deliverToRecord(
    record: RelayRecord,
    payload: RelayMessagePayload,
    fallbackEnv?: Record<string, string>,
    timeoutMs = DEFAULT_DELIVERY_TIMEOUT_MS
  ): Promise<RelayDeliveryResult> {
    return deliverRelayToRecord(
      {
        nodeName: this.nodeName,
        publicBaseUrl: this.publicBaseUrl,
        hasCustomFetch: this.hasCustomFetch,
        fetchImpl: this.fetchImpl,
        lookupHost: this.lookupHost,
        atMs: this.now(),
        recordDeliveryOutcome: (id, ok, atMs, error) => this.recordDeliveryOutcome(id, ok, atMs, error)
      },
      record,
      payload,
      fallbackEnv,
      timeoutMs
    );
  }

  async sendMessage(
    params: RelaySendParams,
    fallbackEnv?: Record<string, string>
  ): Promise<RelaySendResult> {
    let targets: RelayRecord[] = [];
    if (params.relayId?.trim()) {
      const rec = await this.get(params.relayId.trim());
      if (!rec) {
        throw new Error(`Relay not found: ${params.relayId}`);
      }
      if (!rec.enabled) {
        throw new Error(`Relay "${rec.id}" is disabled. Enable it first.`);
      }
      targets = [rec];
    } else {
      const all = await this.list();
      targets = all.filter(r => r.enabled);
      if (params.event && params.event !== "manual") {
        targets = targets.filter(r => r.events.includes(params.event!));
      }
    }

    if (targets.length === 0) {
      return { ok: false, sentCount: 0, failedCount: 0, results: [] };
    }

    const results = await Promise.all(
      targets.map(rec =>
        this.deliverToRecord(
          rec,
          {
            event: params.event ?? "manual",
            title: params.title,
            summary: params.summary,
            text: params.text,
            level: params.level ?? "info",
            sessionId: params.sessionId,
            accountEmail: params.accountEmail,
            chatPlatform: params.chatPlatform,
            chatTitle: params.chatTitle,
            conversationUrl: params.conversationUrl,
            devices: params.devices,
            dashboardUrl: params.dashboardUrl
          },
          fallbackEnv,
          params.timeoutMs ?? DEFAULT_DELIVERY_TIMEOUT_MS
        )
      )
    );
    const sentCount = results.filter(r => r.ok).length;
    const failedCount = results.length - sentCount;
    return {
      ok: sentCount > 0 && failedCount === 0,
      sentCount,
      failedCount,
      results
    };
  }

  async testRelay(
    id: string,
    fallbackEnv?: Record<string, string>,
    accountEmail?: string
  ): Promise<RelayDeliveryResult> {
    const rec = await this.get(id);
    if (!rec) {
      throw new Error(`Relay not found: ${id}`);
    }
    return this.deliverToRecord(
      rec,
      {
        event: "manual",
        title: "ทดสอบการเชื่อมต่อ Nomsod Relay",
        summary: `เชื่อมต่อช่องทาง "${rec.name}" (${rec.id}) สำเร็จจากโหนด ${this.nodeName}`,
        level: "success",
        accountEmail
      },
      fallbackEnv
    );
  }

  async notifySessionEvent(
    event: Extract<RelayEventType, "session.close" | "session.checkpoint">,
    session: SessionRecord,
    extraNote?: string,
    fallbackEnv?: Record<string, string>
  ): Promise<RelaySendResult> {
    const all = await this.list();
    const targets = all.filter(r => r.enabled && r.events.includes(event));
    if (targets.length === 0) {
      return { ok: true, sentCount: 0, failedCount: 0, results: [] };
    }
    const payload: RelayMessagePayload = {
      event,
      title: session.title || session.sessionId,
      summary: (extraNote || session.summary || session.currentState || "").trim() || undefined,
      level: event === "session.close" ? "success" : "info",
      sessionId: session.sessionId,
      accountEmail: session.accountEmail,
      chatPlatform: session.chatPlatform,
      chatTitle: session.chatTitle,
      conversationUrl: session.conversationUrl,
      devices: session.devices
    };
    const results = await Promise.all(
      targets.map(rec => this.deliverToRecord(rec, payload, fallbackEnv))
    );
    const sentCount = results.filter(r => r.ok).length;
    const failedCount = results.length - sentCount;
    if (failedCount > 0) {
      for (const r of results.filter(x => !x.ok)) {
        this.log("warn", `auto-notify ${event} failed for ${r.relayId}: ${r.error}`);
      }
    }
    return { ok: failedCount === 0, sentCount, failedCount, results };
  }

  async notifyPeers(): Promise<number> {
    return notifyRelayPeers(this.peerSyncContext());
  }

  async syncWithPeers(): Promise<{ peersReached: number; applied: number }> {
    if (this.stopped || !this.resolvePeers || !this.clusterKey) {
      return { peersReached: 0, applied: 0 };
    }
    if (this.syncInFlight) {
      this.syncPending = true;
      return this.syncInFlight;
    }
    const run = (async () => {
      let last = { peersReached: 0, applied: 0 };
      do {
        this.syncPending = false;
        last = await this.syncWithPeersInternal();
      } while (this.syncPending && !this.stopped);
      return last;
    })().finally(() => {
      if (this.syncInFlight === run) {
        this.syncInFlight = undefined;
      }
    });
    this.syncInFlight = run;
    return run;
  }

  private async syncWithPeersInternal(): Promise<{ peersReached: number; applied: number }> {
    if (this.stopped || !this.resolvePeers || !this.clusterKey) {
      return { peersReached: 0, applied: 0 };
    }
    let peersReached = 0;
    let applied = 0;
    let lastError: string | null = null;
    try {
      const ctx = this.peerSyncContext();
      const peers = await this.resolvePeers();
      for (const peer of peers) {
        if (this.stopped) break;
        try {
          const res = await pullRelaysFromPeer(ctx, peer);
          if (res.reached) {
            peersReached += 1;
          }
          applied += res.applied;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          lastError = msg;
          this.log("warn", `relay sync with ${peer} failed: ${msg}`);
        }
      }
      this.lastSyncAt = new Date(this.now()).toISOString();
      this.lastSyncPeersReached = peersReached;
      this.lastSyncApplied = applied;
      this.lastSyncError = lastError;
      return { peersReached, applied };
    } catch (err) {
      this.lastSyncError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  async servePeerHttp(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    return serveRelayPeerHttp(this.peerSyncContext(), req, res, url);
  }
}

import dns from "node:dns/promises";
import { promises as fs } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { URL } from "node:url";
import {
  assertNoLiteralSecretsInRelayMap,
  formatTelegramHtmlMessage,
  normalizeRelayEvents,
  resolveRelayPlaceholders,
  validateRelayId,
  type RelayDeliveryResult,
  type RelayDeliveryRuntimeState,
  type RelayEventType,
  type RelayListItem,
  type RelayManifest,
  type RelayManifestEntry,
  type RelayMessagePayload,
  type RelayProvider,
  type RelayRecord,
  type RelaySaveParams,
  type RelaySendParams,
  type RelaySendResult,
  type RelaySyncStatus
} from "../shared/relay-types.js";
import type { SessionRecord } from "../shared/session-types.js";
import {
  AsyncMutex,
  SHA256_HEX_RE,
  assertNoSymlinkInside,
  atomicWriteUtf8,
  createPeerRequestAuth,
  decodeStrictUtf8Buffer,
  getBlockedNomsodInternalPorts,
  httpRequestBuffer,
  isConfirmedMissing,
  isRemoteManifestEntryNewer,
  isValidRemoteTimestamp,
  isWindowsReservedSegment,
  nullProtoRecord,
  readBoundedUtf8File,
  safeUnlink,
  sha256Utf8,
  signPeerResponse,
  verifyPeerAuthRequest,
  verifyPeerResponseSig
} from "./cluster-sync-utils.js";

export type RelayPeerProvider = () => Promise<string[]>;
export type RelayDnsLookup = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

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
const MAX_RELAY_RESPONSE_BYTES = 64 * 1024;
const MAX_RELAYS = 50;
const MAX_MANIFEST_ENTRIES = 500;
const TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_DELIVERY_TIMEOUT_MS = 15_000;
const ENV_PLACEHOLDER_TEST_RE = /\$\{[A-Z0-9_]{1,80}\}/;
const SENSITIVE_HEADER_KEY_RE = /auth|token|secret|key|pass|cookie|sign/i;

function sanitizeStringMap(raw: unknown, maxEntries = 40): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = String(k || "").trim().slice(0, 128);
    if (!key) continue;
    out[key] = String(v ?? "").slice(0, 1024);
    count += 1;
    if (count >= maxEntries) break;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const t = String(item ?? "").trim().toLowerCase().slice(0, 40);
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= 12) break;
  }
  return out;
}

function sanitizeHttpUrl(raw: string, label: string): string {
  const trimmed = (raw || "").trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${label} URL "${raw}".`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported ${label} URL scheme "${parsed.protocol}". Use http:// or https://.`);
  }
  return trimmed;
}

function isTailscaleCgnatIp(host: string): boolean {
  const m = host.match(/^100\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const second = Number(m[1]);
  return second >= 64 && second <= 127;
}

function isRfc1918Ip(host: string): boolean {
  if (host.startsWith("10.") || host.startsWith("192.168.")) return true;
  const m = host.match(/^172\.(\d+)\.\d+\.\d+$/);
  if (!m) return false;
  const second = Number(m[1]);
  return second >= 16 && second <= 31;
}

export function getBlockedNomsodPorts(): Set<number> {
  return getBlockedNomsodInternalPorts();
}

function extractMappedIpv4(host: string): string | null {
  const dotted = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (dotted) return dotted[1];
  const hexPair = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (hexPair) {
    const hi = parseInt(hexPair[1], 16);
    const lo = parseInt(hexPair[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

function assertSafeRelayHostOrIp(rawHost: string, port: number, label: string): void {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const mappedIpv4 = extractMappedIpv4(host);
  if (mappedIpv4) {
    assertSafeRelayHostOrIp(mappedIpv4, port, label);
    return;
  }
  if (
    host === "0.0.0.0" ||
    host.startsWith("0.") ||
    host === "::" ||
    host === "metadata" ||
    host.startsWith("metadata.") ||
    host === "metadata.google.internal" ||
    host === "169.254.169.254" ||
    host.startsWith("169.254.") ||
    /^fe[89ab][0-9a-f]:/i.test(host) ||
    /^f[cd][0-9a-f]{2}:/i.test(host) ||
    isTailscaleCgnatIp(host)
  ) {
    throw new Error(`Refusing to call blocked internal/metadata host for ${label}: ${host}`);
  }
  const isLoopback =
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    host.startsWith("127.");
  if (isLoopback) {
    if (getBlockedNomsodPorts().has(port)) {
      throw new Error(`Refusing to call internal Nomsod loopback port (${port}) for ${label}`);
    }
    if (process.env.NOMSOD_RELAY_ALLOW_LOOPBACK !== "true") {
      throw new Error(`Refusing to call loopback host for ${label}: ${host}`);
    }
    return;
  }
  if (isRfc1918Ip(host) && getBlockedNomsodPorts().has(port)) {
    throw new Error(`Refusing to call internal Nomsod port (${port}) on private host for ${label}`);
  }
}

export function assertSafeRelayUrl(rawUrl: string, label: string): URL {
  const cleaned = sanitizeHttpUrl(rawUrl, label);
  const parsed = new URL(cleaned);
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  assertSafeRelayHostOrIp(parsed.hostname, port, label);
  return parsed;
}

export function validateTelegramApiBaseUrl(rawUrl: string): string {
  const cleaned = sanitizeHttpUrl(rawUrl, "Telegram apiBaseUrl").replace(/\/+$/, "");
  const parsed = new URL(cleaned);
  if (parsed.protocol !== "https:") {
    throw new Error(`Telegram apiBaseUrl must use https:// (got "${parsed.protocol}").`);
  }
  const allowCustom = process.env.NOMSOD_RELAY_ALLOW_CUSTOM_TELEGRAM_API_BASE === "true";
  if (!allowCustom) {
    if (parsed.origin !== "https://api.telegram.org" || (parsed.pathname && parsed.pathname !== "/")) {
      throw new Error(
        'Custom Telegram apiBaseUrl is not allowed. Only "https://api.telegram.org" is permitted unless NOMSOD_RELAY_ALLOW_CUSTOM_TELEGRAM_API_BASE=true.'
      );
    }
    return "https://api.telegram.org";
  }
  assertSafeRelayUrl(cleaned, "Telegram apiBaseUrl");
  return cleaned;
}

export type PinnedRelayAddress = { address: string; family: 4 | 6 };

export async function assertSafeRelayUrlResolved(
  rawUrl: string,
  label: string,
  lookupHost?: RelayDnsLookup,
  skipLiveDns = false
): Promise<PinnedRelayAddress | undefined> {
  const parsed = assertSafeRelayUrl(rawUrl, label);
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || net.isIP(host) !== 0) {
    return undefined;
  }
  if (skipLiveDns && !lookupHost) {
    return undefined;
  }
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  let records: Array<{ address: string; family: number }>;
  try {
    records = lookupHost
      ? await lookupHost(host)
      : await dns.lookup(host, { all: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Refusing to call ${label} host "${host}": DNS resolution failed (${msg})`);
  }
  if (!records || records.length === 0) {
    throw new Error(`Refusing to call ${label} host "${host}": DNS resolution returned no addresses`);
  }
  for (const entry of records) {
    assertSafeRelayHostOrIp(entry.address, port, label);
  }
  const first = records[0]!;
  return {
    address: first.address,
    family: first.family === 6 ? 6 : 4
  };
}

export async function sendPinnedRelayHttp(
  rawUrl: string,
  method: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
  pinnedAddress?: PinnedRelayAddress
): Promise<{ status: number; ok: boolean; bodyText: string }> {
  const parsed = new URL(rawUrl);
  const isHttps = parsed.protocol === "https:";
  const mod = isHttps ? https : http;
  const payload = Buffer.from(body, "utf8");
  const reqHeaders: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower === "content-length" || lower === "transfer-encoding" || lower === "host") {
      continue;
    }
    reqHeaders[k] = v;
  }
  reqHeaders["content-length"] = payload.byteLength;
  const clampedTimeout = Math.max(1_000, Math.min(60_000, timeoutMs));
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (
      err: Error | null,
      value?: { status: number; ok: boolean; bodyText: string }
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value!);
    };

    const reqOptions: http.RequestOptions = {
      method,
      headers: reqHeaders,
      ...(pinnedAddress
        ? {
            lookup: ((_hostname: string, options: any, cb: any) => {
              const callback = typeof options === "function" ? options : cb;
              if (options && typeof options === "object" && options.all) {
                callback(null, [{ address: pinnedAddress.address, family: pinnedAddress.family }]);
              } else {
                callback(null, pinnedAddress.address, pinnedAddress.family);
              }
            }) as any
          }
        : {})
    };

    const req = mod.request(parsed, reqOptions, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        res.resume();
        finish(new Error(`Relay HTTP request redirected (HTTP ${status}), redirects are not allowed.`));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      let truncated = false;
      res.on("data", (chunk: Buffer | string) => {
        if (truncated) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remaining = MAX_RELAY_RESPONSE_BYTES - total;
        if (buf.byteLength >= remaining) {
          if (remaining > 0) {
            chunks.push(buf.subarray(0, remaining));
            total += remaining;
          }
          truncated = true;
          finish(null, {
            status,
            ok: status >= 200 && status < 300,
            bodyText: Buffer.concat(chunks, total).toString("utf8")
          });
          res.destroy();
          req.destroy();
          return;
        }
        chunks.push(buf);
        total += buf.byteLength;
      });
      res.on("end", () => {
        finish(null, {
          status,
          ok: status >= 200 && status < 300,
          bodyText: Buffer.concat(chunks, total).toString("utf8")
        });
      });
      res.on("aborted", () => {
        if (!truncated) {
          finish(new Error("Relay HTTP response aborted mid-stream."));
        }
      });
      res.on("close", () => {
        if (!truncated && !res.complete) {
          finish(new Error("Relay HTTP response closed prematurely before completion."));
        }
      });
      res.on("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
    });

    const timer = setTimeout(() => {
      req.destroy(new Error(`Relay HTTP request timed out after ${clampedTimeout}ms`));
    }, clampedTimeout);
    timer.unref();

    req.on("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
    req.end(payload);
  });
}

function validateRelayConfig(
  provider: RelayProvider,
  config: Record<string, string> | undefined,
  headers: Record<string, string> | undefined
): Record<string, string> {
  if (provider !== "telegram" && provider !== "webhook") {
    throw new Error(`Invalid relay provider "${String(provider)}". Use "telegram" or "webhook".`);
  }
  assertNoLiteralSecretsInRelayMap(config, "config");
  assertNoLiteralSecretsInRelayMap(headers, "headers");

  const normalized: Record<string, string> = { ...(config || {}) };
  if (provider === "telegram") {
    const botToken = (normalized.botToken || "").trim();
    const chatId = (normalized.chatId || "").trim();
    if (!botToken) {
      throw new Error(
        'Telegram relay requires config.botToken (use a "${TELEGRAM_BOT_TOKEN}" placeholder backed by Encrypted Cluster Secrets).'
      );
    }
    if (!chatId) {
      throw new Error("Telegram relay requires config.chatId.");
    }
    normalized.botToken = botToken;
    normalized.chatId = chatId;
    if (normalized.apiBaseUrl?.trim()) {
      const rawBase = normalized.apiBaseUrl.trim();
      if (!ENV_PLACEHOLDER_TEST_RE.test(rawBase)) {
        normalized.apiBaseUrl = validateTelegramApiBaseUrl(rawBase);
      } else {
        normalized.apiBaseUrl = rawBase.replace(/\/+$/, "");
      }
    } else {
      delete normalized.apiBaseUrl;
    }
  } else if (provider === "webhook") {
    const url = (normalized.url || "").trim();
    if (!url) {
      throw new Error("Webhook relay requires config.url.");
    }
    if (!ENV_PLACEHOLDER_TEST_RE.test(url)) {
      assertSafeRelayUrl(url, "webhook");
    }
    normalized.url = url;
    const method = (normalized.method || "POST").trim().toUpperCase();
    if (method !== "POST" && method !== "PUT") {
      throw new Error(`Unsupported webhook HTTP method "${method}". Use POST or PUT.`);
    }
    normalized.method = method;
  }
  return normalized;
}

function collectUrlSecretValues(rawUrl: string | undefined, target: Set<string>): void {
  if (!rawUrl) return;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username && parsed.username.length >= 4) target.add(parsed.username);
    if (parsed.password && parsed.password.length >= 4) target.add(parsed.password);
    for (const [, val] of parsed.searchParams) {
      if (val && val.length >= 4) target.add(val);
    }
  } catch {
    // Ignore unparseable URL
  }
}

function redactErrorSecret(message: string, secrets: Iterable<string>): string {
  const candidates = new Set<string>();
  for (const s of secrets) {
    if (!s || s.length < 4) continue;
    candidates.add(s);
    try {
      const encoded = encodeURIComponent(s);
      if (encoded !== s && encoded.length >= 4) candidates.add(encoded);
    } catch {
      // Ignore encoding errors
    }
  }
  const sorted = Array.from(candidates).sort((a, b) => b.length - a.length);
  let out = message;
  for (const s of sorted) {
    out = out.split(s).join("[REDACTED]");
  }
  return out;
}

async function readBoundedResponseText(
  response: Response,
  maxBytes = MAX_RELAY_RESPONSE_BYTES
): Promise<string> {
  if (!response.body || typeof response.body.getReader !== "function") {
    const raw = await response.text();
    return raw.length > maxBytes ? raw.slice(0, maxBytes) : raw;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const remaining = maxBytes - total;
        if (value.byteLength >= remaining) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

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
    const atMs = this.now();
    const effectivePayload: RelayMessagePayload = {
      ...payload,
      dashboardUrl: payload.dashboardUrl || (this.publicBaseUrl || undefined)
    };
    const {
      resolved: cfg,
      missingVars,
      blockedVars,
      resolvedSecretValues: cfgSecrets
    } = resolveRelayPlaceholders(record.config, process.env, fallbackEnv);
    const {
      resolved: hdrs,
      missingVars: hdrMissing,
      blockedVars: hdrBlocked,
      resolvedSecretValues: hdrSecrets
    } = resolveRelayPlaceholders(record.headers, process.env, fallbackEnv);

    const allBlocked = [...new Set([...blockedVars, ...hdrBlocked])];
    const allMissing = [...new Set([...missingVars, ...hdrMissing])];
    if (allBlocked.length > 0) {
      const err = `Blocked environment variable(s) in relay "${record.id}": ${allBlocked.join(", ")}`;
      this.recordDeliveryOutcome(record.id, false, atMs, err);
      return { relayId: record.id, name: record.name, provider: record.provider, ok: false, error: err, deliveredAtMs: atMs };
    }
    if (allMissing.length > 0) {
      const err = `Missing secret/env variable(s) for relay "${record.id}": ${allMissing.join(", ")}`;
      this.recordDeliveryOutcome(record.id, false, atMs, err);
      return { relayId: record.id, name: record.name, provider: record.provider, ok: false, error: err, deliveredAtMs: atMs };
    }

    const secretSet = new Set<string>();
    for (const s of cfgSecrets) secretSet.add(s);
    for (const s of hdrSecrets) secretSet.add(s);
    if (record.provider === "telegram" && cfg.botToken) {
      secretSet.add(cfg.botToken);
      const trimmedToken = cfg.botToken.trim();
      if (trimmedToken.length >= 4) secretSet.add(trimmedToken);
    }
    collectUrlSecretValues(cfg.url, secretSet);
    collectUrlSecretValues(cfg.apiBaseUrl, secretSet);
    for (const [k, v] of Object.entries(hdrs)) {
      if (SENSITIVE_HEADER_KEY_RE.test(k) && v) {
        secretSet.add(v);
        const schemeMatch = v.match(/^(?:bearer|basic|token)\s+(.+)$/i);
        if (schemeMatch?.[1]) secretSet.add(schemeMatch[1].trim());
      }
    }

    try {
      if (record.provider === "telegram") {
        const botToken = (cfg.botToken || "").trim();
        const chatId = (cfg.chatId || "").trim();
        if (!botToken || !chatId) {
          throw new Error(`Telegram relay "${record.id}" is missing botToken or chatId.`);
        }
        const apiBase = cfg.apiBaseUrl?.trim()
          ? validateTelegramApiBaseUrl(cfg.apiBaseUrl)
          : "https://api.telegram.org";
        const pinnedAddress = await assertSafeRelayUrlResolved(
          apiBase,
          "Telegram apiBaseUrl",
          this.lookupHost,
          this.hasCustomFetch
        );
        const text = formatTelegramHtmlMessage(effectivePayload, this.nodeName);
        const endpoint = `${apiBase}/bot${botToken}/sendMessage`;
        const reqBody = JSON.stringify({
          chat_id: chatId,
          text,
          parse_mode: "HTML",
          disable_web_page_preview: true
        });
        const clampedTimeout = Math.max(1_000, Math.min(60_000, timeoutMs));
        let status: number;
        let ok: boolean;
        let bodyText: string;
        if (this.hasCustomFetch) {
          const response = await this.fetchImpl(endpoint, {
            method: "POST",
            redirect: "error",
            headers: { "content-type": "application/json" },
            body: reqBody,
            signal: AbortSignal.timeout(clampedTimeout)
          });
          status = response.status;
          ok = response.ok;
          bodyText = await readBoundedResponseText(response, MAX_RELAY_RESPONSE_BYTES);
        } else {
          const pinned = await sendPinnedRelayHttp(
            endpoint,
            "POST",
            { "content-type": "application/json" },
            reqBody,
            clampedTimeout,
            pinnedAddress
          );
          status = pinned.status;
          ok = pinned.ok;
          bodyText = pinned.bodyText;
        }
        let parsed: any = null;
        try {
          parsed = JSON.parse(bodyText);
        } catch {
          // Non-JSON
        }
        if (!ok || (parsed && parsed.ok === false)) {
          const desc = parsed?.description || bodyText.slice(0, 240) || `HTTP ${status}`;
          throw new Error(`Telegram API error (${status}): ${desc}`);
        }
        const messageId =
          parsed?.result?.message_id !== undefined ? String(parsed.result.message_id) : undefined;
        this.recordDeliveryOutcome(record.id, true, atMs);
        return {
          relayId: record.id,
          name: record.name,
          provider: record.provider,
          ok: true,
          statusCode: status,
          ...(messageId ? { messageId } : {}),
          deliveredAtMs: atMs
        };
      }

      // Webhook provider
      const url = sanitizeHttpUrl(cfg.url || "", "webhook");
      const pinnedAddress = await assertSafeRelayUrlResolved(
        url,
        "webhook",
        this.lookupHost,
        this.hasCustomFetch
      );
      const method = (cfg.method || "POST").toUpperCase();
      const reqHeaders = {
        "content-type": "application/json",
        ...hdrs
      };
      const reqBody = JSON.stringify({
        source: "nomsod-mcp",
        nodeName: this.nodeName,
        sentAt: new Date(atMs).toISOString(),
        ...effectivePayload
      });
      const clampedTimeout = Math.max(1_000, Math.min(60_000, timeoutMs));
      let status: number;
      let ok: boolean;
      let bodyText = "";
      if (this.hasCustomFetch) {
        const response = await this.fetchImpl(url, {
          method,
          redirect: "error",
          headers: reqHeaders,
          body: reqBody,
          signal: AbortSignal.timeout(clampedTimeout)
        });
        status = response.status;
        ok = response.ok;
        if (!ok) {
          bodyText = await readBoundedResponseText(response, MAX_RELAY_RESPONSE_BYTES).catch(() => "");
        } else {
          await response.body?.cancel().catch(() => {});
        }
      } else {
        const pinned = await sendPinnedRelayHttp(
          url,
          method,
          reqHeaders,
          reqBody,
          clampedTimeout,
          pinnedAddress
        );
        status = pinned.status;
        ok = pinned.ok;
        bodyText = pinned.bodyText;
      }
      if (!ok) {
        throw new Error(`Webhook HTTP ${status}: ${bodyText.slice(0, 200)}`);
      }
      this.recordDeliveryOutcome(record.id, true, atMs);
      return {
        relayId: record.id,
        name: record.name,
        provider: record.provider,
        ok: true,
        statusCode: status,
        deliveredAtMs: atMs
      };
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = redactErrorSecret(rawMsg, secretSet);
      this.recordDeliveryOutcome(record.id, false, atMs, safeMsg);
      return {
        relayId: record.id,
        name: record.name,
        provider: record.provider,
        ok: false,
        error: safeMsg,
        deliveredAtMs: atMs
      };
    }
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

  private async notifyPeers(): Promise<number> {
    if (this.stopped || !this.resolvePeers || !this.clusterId || !this.clusterKey) return 0;
    let peers: string[];
    try {
      peers = await this.resolvePeers();
    } catch {
      return 0;
    }
    if (peers.length === 0) return 0;
    const target = "/internal/relays/notify";
    let reached = 0;
    await Promise.all(
      peers.map(async peer => {
        try {
          const cleanBase = peer.replace(/\/+$/, "");
          const { headers, reqNonce } = createPeerRequestAuth(
            this.clusterId,
            this.clusterKey,
            "POST",
            cleanBase,
            target
          );
          const resp = await httpRequestBuffer(`${cleanBase}${target}`, "POST", 16 * 1024, 4_000, headers);
          if (!resp || resp.status < 200 || resp.status >= 300) return;
          const sig = String(resp.headers["x-nomsod-peer-sig"] || "");
          if (verifyPeerResponseSig(this.clusterId, this.clusterKey, reqNonce, resp.status, resp.body, sig)) {
            reached += 1;
          }
        } catch {
          // Best-effort peer notify
        }
      })
    );
    return reached;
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
      const peers = await this.resolvePeers();
      for (const peer of peers) {
        if (this.stopped) break;
        try {
          const res = await this.pullFromPeer(peer);
          if (res.reached) {
            peersReached += 1;
          }
          applied += res.applied;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          lastError = msg;
          this.log(
            "warn",
            `relay sync with ${peer} failed: ${msg}`
          );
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

  private async pullFromPeer(peerBase: string): Promise<{ reached: boolean; applied: number }> {
    const cleanBase = peerBase.replace(/\/+$/, "");
    const target = "/internal/relays/manifest";
    const { headers, reqNonce } = createPeerRequestAuth(this.clusterId, this.clusterKey, "GET", cleanBase, target);
    const resp = await httpRequestBuffer(`${cleanBase}${target}`, "GET", MAX_MANIFEST_BYTES, 5_000, headers);
    if (!resp || resp.status !== 200) return { reached: false, applied: 0 };
    const sig = String(resp.headers["x-nomsod-peer-sig"] || "");
    if (!verifyPeerResponseSig(this.clusterId, this.clusterKey, reqNonce, resp.status, resp.body, sig)) {
      throw new Error("Invalid peer signature on relay manifest");
    }
    const rawManifest = decodeStrictUtf8Buffer(resp.body);
    const remote = JSON.parse(rawManifest) as RelayManifest;
    if (!remote || remote.version !== 1 || !remote.entries || typeof remote.entries !== "object") {
      return { reached: false, applied: 0 };
    }

    let applied = 0;
    const remoteEntries = Object.entries(remote.entries).slice(0, MAX_MANIFEST_ENTRIES);
    const nowMs = this.now();
    const tombstoneCutoff = nowMs - TOMBSTONE_RETENTION_MS;

    for (const [rawId, rEntry] of remoteEntries) {
      if (this.stopped) break;
      if (!rEntry || typeof rEntry !== "object") continue;
      let id: string;
      try {
        id = validateRelayId(rawId);
      } catch {
        continue;
      }
      if (!isValidRemoteTimestamp(rEntry.updatedAtMs, nowMs)) continue;

      const normalizedRemote: RelayManifestEntry = {
        id,
        sha256: typeof rEntry.sha256 === "string" ? rEntry.sha256 : "",
        bytes:
          typeof rEntry.bytes === "number" && Number.isFinite(rEntry.bytes) && rEntry.bytes >= 0
            ? Math.trunc(rEntry.bytes)
            : 0,
        updatedAtMs: Math.trunc(rEntry.updatedAtMs),
        originNode:
          typeof rEntry.originNode === "string" && rEntry.originNode.trim().length > 0
            ? rEntry.originNode.trim()
            : typeof remote.nodeName === "string" && remote.nodeName.trim().length > 0
              ? remote.nodeName.trim()
              : "peer",
        ...(rEntry.deleted ? { deleted: true } : {})
      };

      const local = Object.hasOwn(this.manifest.entries, id)
        ? this.manifest.entries[id]
        : undefined;
      if (!isRemoteManifestEntryNewer(local, normalizedRemote)) continue;

      if (normalizedRemote.deleted) {
        const hasActiveLocal = Boolean(local && !local.deleted);
        if (!hasActiveLocal && normalizedRemote.updatedAtMs < tombstoneCutoff) {
          continue;
        }
        const didApply = await this.mutex.runExclusive(async () => {
          const cur = Object.hasOwn(this.manifest.entries, id)
            ? this.manifest.entries[id]
            : undefined;
          if (!isRemoteManifestEntryNewer(cur, normalizedRemote)) return false;
          const curActive = Boolean(cur && !cur.deleted);
          if (!curActive && normalizedRemote.updatedAtMs < tombstoneCutoff) {
            return false;
          }
          const filePath = this.recordPath(id);
          await assertNoSymlinkInside(filePath, this.storeDir);
          await safeUnlink(filePath);
          this.runtimeDelivery.delete(id);
          this.manifest.entries[id] = {
            id,
            sha256: "",
            bytes: 0,
            updatedAtMs: normalizedRemote.updatedAtMs,
            originNode: normalizedRemote.originNode,
            deleted: true
          };
          this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, normalizedRemote.updatedAtMs);
          await this.saveManifestLocked();
          return true;
        });
        if (didApply) applied += 1;
        continue;
      }

      if (!SHA256_HEX_RE.test(normalizedRemote.sha256)) continue;
      try {
        const fTarget = `/internal/relays/file?id=${encodeURIComponent(id)}`;
        const { headers: fHeaders, reqNonce: fNonce } = createPeerRequestAuth(
          this.clusterId,
          this.clusterKey,
          "GET",
          cleanBase,
          fTarget
        );
        const fResp = await httpRequestBuffer(`${cleanBase}${fTarget}`, "GET", MAX_RECORD_BYTES, 5_000, fHeaders);
        if (!fResp || fResp.status !== 200) continue;
        const fSig = String(fResp.headers["x-nomsod-peer-sig"] || "");
        if (!verifyPeerResponseSig(this.clusterId, this.clusterKey, fNonce, fResp.status, fResp.body, fSig)) {
          continue;
        }
        const rawRecord = decodeStrictUtf8Buffer(fResp.body);
        if (sha256Utf8(rawRecord) !== normalizedRemote.sha256) continue;
        const parsed = JSON.parse(rawRecord) as RelayRecord;
        if (parsed.version !== 1 || parsed.id !== id) continue;
        validateRelayConfig(parsed.provider, parsed.config, parsed.headers);
        const didApply = await this.mutex.runExclusive(async () => {
          const cur = Object.hasOwn(this.manifest.entries, id)
            ? this.manifest.entries[id]
            : undefined;
          if (!isRemoteManifestEntryNewer(cur, normalizedRemote)) return false;
          const isNewActive = !cur || Boolean(cur.deleted);
          if (isNewActive && this.countActiveRelaysLocked() >= MAX_RELAYS) {
            return false;
          }
          const filePath = this.recordPath(id);
          await assertNoSymlinkInside(filePath, this.storeDir);
          await atomicWriteUtf8(filePath, rawRecord);
          this.manifest.entries[id] = {
            id,
            sha256: normalizedRemote.sha256,
            bytes: Buffer.byteLength(rawRecord, "utf8"),
            updatedAtMs: normalizedRemote.updatedAtMs,
            originNode: normalizedRemote.originNode
          };
          this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, normalizedRemote.updatedAtMs);
          await this.saveManifestLocked();
          return true;
        });
        if (didApply) applied += 1;
      } catch (err: any) {
        this.log("warn", `relay sync entry "${id}" from ${cleanBase} skipped: ${err?.message || err}`);
        continue;
      }
    }

    if (applied > 0) {
      await this.mutex.runExclusive(async () => {
        await this.reconcileLocalFilesLocked();
      });
    }
    return { reached: true, applied };
  }

  async servePeerHttp(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (!url.pathname.startsWith("/internal/relays/")) return false;
    if (!this.clusterKey) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "cluster_key_not_configured" }));
      return true;
    }

    const sendSignedJson = (status: number, bodyText: string, reqNonce: string) => {
      const sig = signPeerResponse(this.clusterId, this.clusterKey, reqNonce, status, bodyText);
      res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-nomsod-peer-sig": sig
      });
      res.end(bodyText);
    };

    if (req.method === "GET" && url.pathname === "/internal/relays/manifest") {
      const target = url.pathname + url.search;
      const auth = verifyPeerAuthRequest(req, target, this.clusterId, this.clusterKey);
      if (!auth.ok) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return true;
      }
      sendSignedJson(200, JSON.stringify(this.manifest), auth.reqNonce);
      return true;
    }

    if (req.method === "GET" && url.pathname === "/internal/relays/file") {
      const target = url.pathname + url.search;
      const auth = verifyPeerAuthRequest(req, target, this.clusterId, this.clusterKey);
      if (!auth.ok) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return true;
      }
      const rawId = url.searchParams.get("id") || "";
      let id: string;
      try {
        id = validateRelayId(rawId);
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_id" }));
        return true;
      }
      try {
        const filePath = this.recordPath(id);
        await assertNoSymlinkInside(filePath, this.storeDir);
        const raw = await readBoundedUtf8File(filePath, this.storeDir, MAX_RECORD_BYTES);
        sendSignedJson(200, raw, auth.reqNonce);
      } catch {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
      }
      return true;
    }

    if (req.method === "POST" && url.pathname === "/internal/relays/notify") {
      const target = url.pathname + url.search;
      const auth = verifyPeerAuthRequest(req, target, this.clusterId, this.clusterKey);
      if (!auth.ok) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return true;
      }
      void this.syncWithPeers().catch(() => {});
      sendSignedJson(200, JSON.stringify({ ok: true }), auth.reqNonce);
      return true;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
    return true;
  }
}

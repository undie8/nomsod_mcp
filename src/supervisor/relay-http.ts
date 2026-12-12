import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { URL } from "node:url";
import {
  assertNoLiteralSecretsInRelayMap,
  formatTelegramHtmlMessage,
  resolveRelayPlaceholders,
  type RelayDeliveryResult,
  type RelayMessagePayload,
  type RelayProvider,
  type RelayRecord
} from "../shared/relay-types.js";
import { getBlockedNomsodInternalPorts } from "./cluster-sync-utils.js";
import {
  extractMappedIpv4,
  isBlockedTransitionIpv6,
  isIpv6LinkLocal,
  isIpv6Loopback,
  isIpv6Multicast,
  isIpv6UniqueLocal,
  isIpv6Unspecified
} from "../shared/ssrf-ip.js";

export type RelayDnsLookup = (hostname: string) => Promise<Array<{ address: string; family: number }>>;
export type PinnedRelayAddress = { address: string; family: 4 | 6 };

export const MAX_RELAY_RESPONSE_BYTES = 64 * 1024;
export const DEFAULT_DELIVERY_TIMEOUT_MS = 15_000;
export const ENV_PLACEHOLDER_TEST_RE = /\$\{[A-Z0-9_]{1,80}\}/;
const SENSITIVE_HEADER_KEY_RE = /auth|token|secret|key|pass|cookie|sign/i;

export function sanitizeStringMap(raw: unknown, maxEntries = 40): Record<string, string> | undefined {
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

export function sanitizeTags(raw: unknown): string[] {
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

export function sanitizeHttpUrl(raw: string, label: string): string {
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
    isIpv6Unspecified(host) ||
    host === "metadata" ||
    host.startsWith("metadata.") ||
    host === "metadata.google.internal" ||
    host === "169.254.169.254" ||
    host.startsWith("169.254.") ||
    isIpv6LinkLocal(host) ||
    isIpv6UniqueLocal(host) ||
    isIpv6Multicast(host) ||
    isBlockedTransitionIpv6(host) ||
    isTailscaleCgnatIp(host)
  ) {
    throw new Error(`Refusing to call blocked internal/metadata host for ${label}: ${host}`);
  }
  const isLoopback =
    host === "localhost" ||
    host.endsWith(".localhost") ||
    isIpv6Loopback(host) ||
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
            lookup: ((_hostname: string, options: unknown, cb?: (...args: unknown[]) => void) => {
              const callback = typeof options === "function" ? (options as (...args: unknown[]) => void) : cb;
              if (typeof callback !== "function") return;
              if (options && typeof options === "object" && (options as { all?: boolean }).all) {
                callback(null, [{ address: pinnedAddress.address, family: pinnedAddress.family }]);
              } else {
                callback(null, pinnedAddress.address, pinnedAddress.family);
              }
            }) as http.RequestOptions["lookup"]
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

export function validateRelayConfig(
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

export function collectUrlSecretValues(rawUrl: string | undefined, target: Set<string>): void {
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

export function redactErrorSecret(message: string, secrets: Iterable<string>): string {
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

export async function readBoundedResponseText(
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

export interface RelayDeliveryContext {
  nodeName: string;
  publicBaseUrl: string;
  hasCustomFetch: boolean;
  fetchImpl: typeof fetch;
  lookupHost?: RelayDnsLookup;
  atMs: number;
  recordDeliveryOutcome: (id: string, ok: boolean, atMs: number, error?: string) => void;
}

export async function deliverRelayToRecord(
  ctx: RelayDeliveryContext,
  record: RelayRecord,
  payload: RelayMessagePayload,
  fallbackEnv?: Record<string, string>,
  timeoutMs = DEFAULT_DELIVERY_TIMEOUT_MS
): Promise<RelayDeliveryResult> {
  const { atMs } = ctx;
  const effectivePayload: RelayMessagePayload = {
    ...payload,
    dashboardUrl: payload.dashboardUrl || (ctx.publicBaseUrl || undefined)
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
    ctx.recordDeliveryOutcome(record.id, false, atMs, err);
    return { relayId: record.id, name: record.name, provider: record.provider, ok: false, error: err, deliveredAtMs: atMs };
  }
  if (allMissing.length > 0) {
    const err = `Missing secret/env variable(s) for relay "${record.id}": ${allMissing.join(", ")}`;
    ctx.recordDeliveryOutcome(record.id, false, atMs, err);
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
        ctx.lookupHost,
        ctx.hasCustomFetch
      );
      const text = formatTelegramHtmlMessage(effectivePayload, ctx.nodeName);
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
      if (ctx.hasCustomFetch) {
        const response = await ctx.fetchImpl(endpoint, {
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
      let parsed: { ok?: unknown; description?: unknown; result?: { message_id?: unknown } } | null = null;
      try {
        parsed = JSON.parse(bodyText) as { ok?: unknown; description?: unknown; result?: { message_id?: unknown } };
      } catch {
        // Non-JSON
      }
      if (!ok || (parsed && parsed.ok === false)) {
        const desc =
          (typeof parsed?.description === "string" && parsed.description) ||
          bodyText.slice(0, 240) ||
          `HTTP ${status}`;
        throw new Error(`Telegram API error (${status}): ${desc}`);
      }
      const messageId =
        parsed?.result?.message_id !== undefined ? String(parsed.result.message_id) : undefined;
      ctx.recordDeliveryOutcome(record.id, true, atMs);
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
      ctx.lookupHost,
      ctx.hasCustomFetch
    );
    const method = (cfg.method || "POST").toUpperCase();
    const reqHeaders = {
      "content-type": "application/json",
      ...hdrs
    };
    const reqBody = JSON.stringify({
      source: "nomsod-mcp",
      nodeName: ctx.nodeName,
      sentAt: new Date(atMs).toISOString(),
      ...effectivePayload
    });
    const clampedTimeout = Math.max(1_000, Math.min(60_000, timeoutMs));
    let status: number;
    let ok: boolean;
    let bodyText = "";
    if (ctx.hasCustomFetch) {
      const response = await ctx.fetchImpl(url, {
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
    ctx.recordDeliveryOutcome(record.id, true, atMs);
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
    ctx.recordDeliveryOutcome(record.id, false, atMs, safeMsg);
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

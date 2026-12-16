import crypto from "node:crypto";
import type {
  BrowserEmulateParams,
  BrowserEmulateResult,
  BrowserNetworkMockParams,
  BrowserNetworkMockResult,
  BrowserNetworkMockRule,
  BrowserNetworkPreset
} from "../shared/browser-types.js";
import { getNomsodVersion } from "../shared/version.js";
import { asCdpRecord, type CdpEventListener, type CdpSendFn } from "./browser-cdp-types.js";
import { safeUrl } from "./browser-chrome-discovery.js";
import { safeDiagnosticText } from "./browser-helpers.js";

export interface HarSourceNetworkRecord {
  requestId: string;
  url: string;
  method?: string;
  status?: number;
  mimeType?: string;
  error?: string;
  body?: string;
  timestamp: number;
}

const NETWORK_PRESETS: Record<
  BrowserNetworkPreset,
  { offline: boolean; latency: number; downloadThroughput: number; uploadThroughput: number }
> = {
  none: { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
  offline: { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 },
  "slow-3g": {
    offline: false,
    latency: 400,
    downloadThroughput: Math.floor((500 * 1024) / 8),
    uploadThroughput: Math.floor((500 * 1024) / 8)
  },
  "fast-3g": {
    offline: false,
    latency: 150,
    downloadThroughput: Math.floor((1.6 * 1024 * 1024) / 8),
    uploadThroughput: Math.floor((750 * 1024) / 8)
  },
  "4g": {
    offline: false,
    latency: 40,
    downloadThroughput: Math.floor((12 * 1024 * 1024) / 8),
    uploadThroughput: Math.floor((6 * 1024 * 1024) / 8)
  }
};

const MAX_REGEX_PATTERN_LENGTH = 200;
const NESTED_QUANTIFIER_RE = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*?]|\{[0-9,]+\}\s*[+*?]|\\([1-9])/;

function isUnsafeRegexSource(source: string): boolean {
  if (source.length > MAX_REGEX_PATTERN_LENGTH) return true;
  if (NESTED_QUANTIFIER_RE.test(source)) return true;
  return false;
}

/** Linear-time O(N + M) wildcard matcher supporting `*` (no regex backtracking). */
function linearWildcardMatch(text: string, pattern: string): boolean {
  let ti = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (ti < text.length) {
    if (pi < pattern.length && pattern[pi] === text[ti]) {
      ti += 1;
      pi += 1;
    } else if (pi < pattern.length && pattern[pi] === "*") {
      starIdx = pi;
      matchIdx = ti;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      ti = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") {
    pi += 1;
  }
  return pi === pattern.length;
}

export function matchesUrlPattern(url: string, pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed || trimmed === "*") return true;
  if (trimmed.startsWith("/") && trimmed.endsWith("/") && trimmed.length > 2) {
    const source = trimmed.slice(1, -1);
    if (isUnsafeRegexSource(source)) {
      return false;
    }
    try {
      const re = new RegExp(source, "i");
      return re.test(url);
    } catch {
      return url.includes(trimmed);
    }
  }
  if (trimmed.includes("*")) {
    const collapsed = trimmed.toLowerCase().replace(/\*+/g, "*");
    const lowerUrl = url.toLowerCase();
    return linearWildcardMatch(lowerUrl, collapsed) || linearWildcardMatch(lowerUrl, `*${collapsed}*`);
  }
  return url.toLowerCase().includes(trimmed.toLowerCase());
}

export class BrowserNetworkMockController {
  private rules: BrowserNetworkMockRule[] = [];
  private fetchEnabled = false;
  private matchedCount = 0;
  private unsub: (() => void) | null = null;

  public reset(): void {
    this.rules = [];
    this.fetchEnabled = false;
    this.matchedCount = 0;
    if (this.unsub) {
      this.unsub();
      this.unsub = null;
    }
  }

  public getRules(): BrowserNetworkMockRule[] {
    return this.rules.map(r => ({ ...r, ...(r.headers ? { headers: { ...r.headers } } : {}) }));
  }

  public getMatchedCount(): number {
    return this.matchedCount;
  }

  private ensureListener(
    on: (method: string, cb: CdpEventListener) => () => void,
    send: CdpSendFn
  ): void {
    if (this.unsub) return;
    this.unsub = on("Fetch.requestPaused", (params) => {
      void this.handleRequestPaused(params, send);
    });
  }

  private async handleRequestPaused(params: Record<string, unknown>, send: CdpSendFn): Promise<void> {
    const requestId = typeof params.requestId === "string" ? params.requestId : "";
    if (!requestId) return;
    try {
      const req = asCdpRecord(params.request);
      const url = typeof req.url === "string" ? req.url : "";
      const method = typeof req.method === "string" ? req.method.toUpperCase() : "GET";

      const rule = this.rules.find(r => {
        if (r.method && r.method.toUpperCase() !== method) return false;
        return matchesUrlPattern(url, r.urlPattern);
      });

      if (!rule) {
        await send("Fetch.continueRequest", { requestId }, 5000).catch(() => {});
        return;
      }

      this.matchedCount += 1;
      if (rule.abortReason) {
        await send(
          "Fetch.failRequest",
          { requestId, errorReason: rule.abortReason },
          5000
        );
        return;
      }

      const headersMap: Record<string, string> = { ...(rule.headers ?? {}) };
      if (rule.contentType && !Object.keys(headersMap).some(k => k.toLowerCase() === "content-type")) {
        headersMap["Content-Type"] = rule.contentType;
      }
      if (!Object.keys(headersMap).some(k => k.toLowerCase() === "content-type")) {
        headersMap["Content-Type"] = "application/json; charset=utf-8";
      }
      const responseHeaders = Object.entries(headersMap).map(([name, value]) => ({ name, value }));
      const bodyBase64 = Buffer.from(rule.body ?? "", "utf8").toString("base64");

      await send(
        "Fetch.fulfillRequest",
        {
          requestId,
          responseCode: rule.status ?? 200,
          responseHeaders,
          body: bodyBase64
        },
        5000
      );
    } catch {
      await send("Fetch.continueRequest", { requestId }, 5000).catch(() => {});
    }
  }

  public async execute(
    params: BrowserNetworkMockParams,
    ctx: {
      send: CdpSendFn;
      on: (method: string, cb: CdpEventListener) => () => void;
    }
  ): Promise<BrowserNetworkMockResult> {
    if (params.action === "list") {
      return {
        ok: true,
        action: "list",
        rules: this.getRules(),
        matchedCount: this.matchedCount
      };
    }

    if (params.action === "clear") {
      this.rules = [];
      if (this.fetchEnabled) {
        await ctx.send("Fetch.disable", {}, 5000).catch(() => {});
        this.fetchEnabled = false;
      }
      if (this.unsub) {
        this.unsub();
        this.unsub = null;
      }
      return {
        ok: true,
        action: "clear",
        rules: [],
        matchedCount: this.matchedCount
      };
    }

    if (params.action === "remove") {
      if (!params.id || !params.id.trim()) {
        throw new Error("remove action requires rule id");
      }
      const before = this.rules.length;
      this.rules = this.rules.filter(r => r.id !== params.id);
      const removed = this.rules.length < before;
      if (this.rules.length === 0) {
        if (this.fetchEnabled) {
          await ctx.send("Fetch.disable", {}, 5000).catch(() => {});
          this.fetchEnabled = false;
        }
        if (this.unsub) {
          this.unsub();
          this.unsub = null;
        }
      }
      return {
        ok: true,
        action: "remove",
        removed,
        rules: this.getRules(),
        matchedCount: this.matchedCount
      };
    }

    // action === "add"
    if (!params.urlPattern || !params.urlPattern.trim()) {
      throw new Error("add action requires a non-empty urlPattern");
    }
    const trimmedPattern = params.urlPattern.trim();
    if (trimmedPattern.startsWith("/") && trimmedPattern.endsWith("/") && trimmedPattern.length > 2) {
      const source = trimmedPattern.slice(1, -1);
      if (isUnsafeRegexSource(source)) {
        throw new Error("Unsafe or overly long regex urlPattern rejected");
      }
      try {
        new RegExp(source, "i");
      } catch {
        throw new Error("Invalid regex urlPattern");
      }
    }
    const id = (params.id && params.id.trim()) || `mock_${crypto.randomBytes(4).toString("hex")}`;
    const rule: BrowserNetworkMockRule = {
      id,
      urlPattern: trimmedPattern,
      ...(params.method ? { method: params.method.toUpperCase() } : {}),
      ...(typeof params.status === "number" ? { status: Math.min(Math.max(Math.trunc(params.status), 100), 599) } : {}),
      ...(params.headers ? { headers: { ...params.headers } } : {}),
      ...(typeof params.body === "string" ? { body: params.body } : {}),
      ...(params.contentType ? { contentType: params.contentType } : {}),
      ...(params.abortReason ? { abortReason: params.abortReason } : {})
    };
    this.rules = this.rules.filter(r => r.id !== id);
    this.rules.push(rule);
    this.ensureListener(ctx.on, ctx.send);
    if (!this.fetchEnabled) {
      await ctx.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, 5000);
      this.fetchEnabled = true;
    }
    return {
      ok: true,
      action: "add",
      rules: this.getRules(),
      matchedCount: this.matchedCount
    };
  }
}

export interface Har12Export {
  log: {
    version: "1.2";
    creator: { name: string; version: string };
    pages: Array<{
      startedDateTime: string;
      id: string;
      title: string;
      pageTimings: { onContentLoad: number; onLoad: number };
    }>;
    entries: Array<{
      pageref: string;
      startedDateTime: string;
      time: number;
      request: {
        method: string;
        url: string;
        httpVersion: string;
        cookies: unknown[];
        headers: Array<{ name: string; value: string }>;
        queryString: unknown[];
        headersSize: number;
        bodySize: number;
      };
      response: {
        status: number;
        statusText: string;
        httpVersion: string;
        cookies: unknown[];
        headers: Array<{ name: string; value: string }>;
        content: {
          size: number;
          mimeType: string;
          text?: string;
        };
        redirectURL: string;
        headersSize: number;
        bodySize: number;
        _error?: string;
      };
      cache: Record<string, never>;
      timings: { send: number; wait: number; receive: number };
    }>;
  };
}

export function buildHar12Export(
  records: HarSourceNetworkRecord[],
  pageTitle = "",
  creatorVersion = getNomsodVersion()
): Har12Export {
  const startedMs = records.length > 0 ? records[0].timestamp : Date.now();
  const pageId = "page_1";
  const sanitizedTitle = safeDiagnosticText(pageTitle);
  return {
    log: {
      version: "1.2",
      creator: {
        name: "Nomsod MCP Browser Engine",
        version: creatorVersion
      },
      pages: [
        {
          startedDateTime: new Date(startedMs).toISOString(),
          id: pageId,
          title: sanitizedTitle,
          pageTimings: { onContentLoad: -1, onLoad: -1 }
        }
      ],
      entries: records.map(rec => {
        const bodyText = typeof rec.body === "string" ? safeDiagnosticText(rec.body) : undefined;
        const bodyBytes = bodyText !== undefined ? Buffer.byteLength(bodyText, "utf8") : 0;
        const status = typeof rec.status === "number" ? rec.status : 0;
        const sanitizedError = rec.error ? safeDiagnosticText(rec.error) : undefined;
        return {
          pageref: pageId,
          startedDateTime: new Date(rec.timestamp || startedMs).toISOString(),
          time: 0,
          request: {
            method: rec.method || "GET",
            url: safeUrl(rec.url || ""),
            httpVersion: "HTTP/1.1",
            cookies: [],
            headers: [],
            queryString: [],
            headersSize: -1,
            bodySize: -1
          },
          response: {
            status,
            statusText: status >= 200 && status < 300 ? "OK" : status === 0 ? "" : String(status),
            httpVersion: "HTTP/1.1",
            cookies: [],
            headers: rec.mimeType ? [{ name: "content-type", value: rec.mimeType }] : [],
            content: {
              size: bodyBytes,
              mimeType: rec.mimeType || "application/octet-stream",
              ...(bodyText !== undefined ? { text: bodyText } : {})
            },
            redirectURL: "",
            headersSize: -1,
            bodySize: bodyBytes,
            ...(sanitizedError ? { _error: sanitizedError } : {})
          },
          cache: {},
          timings: { send: 0, wait: 0, receive: 0 }
        };
      })
    }
  };
}

export async function executeBrowserEmulate(
  params: BrowserEmulateParams,
  send: CdpSendFn
): Promise<BrowserEmulateResult> {
  const applied: Record<string, unknown> = {};

  if (typeof params.cpuThrottlingRate === "number" && Number.isFinite(params.cpuThrottlingRate)) {
    const rate = Math.min(Math.max(params.cpuThrottlingRate, 1), 20);
    await send("Emulation.setCPUThrottlingRate", { rate }, 5000);
    applied.cpuThrottlingRate = rate;
  }

  const hasNetworkParams =
    params.networkPreset !== undefined ||
    typeof params.offline === "boolean" ||
    typeof params.latencyMs === "number" ||
    typeof params.downloadThroughput === "number" ||
    typeof params.uploadThroughput === "number";

  if (hasNetworkParams) {
    if (params.networkPreset !== undefined && !Object.hasOwn(NETWORK_PRESETS, params.networkPreset)) {
      throw new Error(`Unsupported networkPreset: ${String(params.networkPreset)}`);
    }
    const preset = params.networkPreset ? NETWORK_PRESETS[params.networkPreset] : NETWORK_PRESETS.none;
    if (
      params.downloadThroughput !== undefined &&
      (typeof params.downloadThroughput !== "number" || !Number.isFinite(params.downloadThroughput) || params.downloadThroughput < -1)
    ) {
      throw new Error("downloadThroughput must be a finite number >= -1");
    }
    if (
      params.uploadThroughput !== undefined &&
      (typeof params.uploadThroughput !== "number" || !Number.isFinite(params.uploadThroughput) || params.uploadThroughput < -1)
    ) {
      throw new Error("uploadThroughput must be a finite number >= -1");
    }
    const conditions = {
      offline: typeof params.offline === "boolean" ? params.offline : preset.offline,
      latency: typeof params.latencyMs === "number" && Number.isFinite(params.latencyMs)
        ? Math.max(0, params.latencyMs)
        : preset.latency,
      downloadThroughput: params.downloadThroughput !== undefined
        ? params.downloadThroughput
        : preset.downloadThroughput,
      uploadThroughput: params.uploadThroughput !== undefined
        ? params.uploadThroughput
        : preset.uploadThroughput
    };
    await send("Network.emulateNetworkConditions", conditions, 5000);
    applied.network = {
      ...(params.networkPreset ? { preset: params.networkPreset } : {}),
      ...conditions
    };
  }

  if (params.geolocation === null) {
    await send("Emulation.clearGeolocationOverride", {}, 5000);
    applied.geolocation = null;
  } else if (params.geolocation && typeof params.geolocation === "object") {
    const { latitude, longitude, accuracy = 50 } = params.geolocation;
    if (
      !Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180 ||
      !Number.isFinite(accuracy) || accuracy < 0
    ) {
      throw new Error("Invalid geolocation coordinates or accuracy (latitude -90..90, longitude -180..180, accuracy >= 0)");
    }
    await send("Emulation.setGeolocationOverride", { latitude, longitude, accuracy }, 5000);
    applied.geolocation = { latitude, longitude, accuracy };
  }

  if (typeof params.timezoneId === "string" && params.timezoneId.trim()) {
    const timezoneId = params.timezoneId.trim();
    await send("Emulation.setTimezoneOverride", { timezoneId }, 5000);
    applied.timezoneId = timezoneId;
  }

  return { ok: true, applied };
}

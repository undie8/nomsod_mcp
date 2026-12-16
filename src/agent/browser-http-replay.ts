import type {
  BrowserRecordedHttpStep,
  BrowserReplayFlowParams,
  BrowserReplayFlowResult,
  BrowserReplayHttpStepResult,
  BrowserStep
} from "../shared/browser-types.js";
import { classifySsrfHost } from "../shared/ssrf-ip.js";
import { assertNavigableUrl, safeUrl } from "./browser-chrome-discovery.js";
import { asCdpRecord, type CdpSendFn } from "./browser-cdp-types.js";
import { safeDiagnosticText } from "./browser-helpers.js";
import { executeBrowserSteps, type BrowserWorkflowDriver } from "./browser-workflow-runner.js";

const SAFE_READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const FORBIDDEN_PARAM_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_HEADER_NAMES = new Set([
  "host",
  "cookie",
  "set-cookie",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "upgrade",
  "te",
  "trailer",
  "origin",
  "referer"
]);
const FORBIDDEN_HEADER_PREFIX_RE = /^(?:proxy-|sec-)/i;
const VALID_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CROSS_ORIGIN_STRIP_HEADERS = new Set(["authorization", "proxy-authorization", "cookie"]);
const PARAM_KEY_RE = /^[a-zA-Z0-9_.-]{1,64}$/;
const SLOT_TOKEN_RE = /\{\{([a-zA-Z0-9_.:-]{1,80})\}\}/g;
const MAX_PARAM_VALUE_LEN = 4_096;
const MAX_PARAMS = 64;
const MAX_REDIRECTS = 5;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_SUMMARY_CHARS = 500;

export class ReplaySecurityError extends Error {
  public readonly code: "ssrf_blocked" | "write_consent_required" | "invalid_param";

  constructor(code: "ssrf_blocked" | "write_consent_required" | "invalid_param", message: string) {
    super(message);
    this.name = "ReplaySecurityError";
    this.code = code;
  }
}

export function validateReplayParams(
  params?: Record<string, string | number | boolean>
): Map<string, string> {
  const out = new Map<string, string>();
  if (!params) return out;
  const entries = Object.entries(params);
  if (entries.length > MAX_PARAMS) {
    throw new ReplaySecurityError("invalid_param", `Too many replay parameters (${entries.length}, max ${MAX_PARAMS})`);
  }
  for (const [key, rawVal] of entries) {
    if (FORBIDDEN_PARAM_KEYS.has(key) || !PARAM_KEY_RE.test(key)) {
      throw new ReplaySecurityError("invalid_param", `Invalid or forbidden replay parameter key: ${key}`);
    }
    const strVal = String(rawVal);
    if (strVal.length > MAX_PARAM_VALUE_LEN) {
      throw new ReplaySecurityError(
        "invalid_param",
        `Replay parameter "${key}" exceeds max length (${MAX_PARAM_VALUE_LEN} chars)`
      );
    }
    if (/[\r\n\0]/.test(strVal)) {
      throw new ReplaySecurityError(
        "invalid_param",
        `Replay parameter "${key}" contains disallowed control characters`
      );
    }
    out.set(key, strVal);
  }
  return out;
}

export function substituteTemplateString(
  template: string,
  validatedParams: Map<string, string>,
  opts: { encodeUriComponent?: boolean; jsonEscape?: boolean } = {}
): string {
  return template.replace(SLOT_TOKEN_RE, (_match, rawKey: string) => {
    const cleanKey = rawKey.startsWith("SECRET:") ? rawKey.slice(7) : rawKey;
    if (FORBIDDEN_PARAM_KEYS.has(cleanKey)) {
      throw new ReplaySecurityError("invalid_param", `Forbidden template slot key: ${cleanKey}`);
    }
    const val = validatedParams.get(rawKey) ?? validatedParams.get(cleanKey);
    if (val === undefined) {
      throw new ReplaySecurityError("invalid_param", `Missing required replay parameter for slot "{{${rawKey}}}"`);
    }
    if (opts.encodeUriComponent) return encodeURIComponent(val);
    if (opts.jsonEscape) return JSON.stringify(val).slice(1, -1);
    return val;
  });
}

export function substituteTemplateValue(
  value: unknown,
  validatedParams: Map<string, string>,
  depth = 0
): unknown {
  if (depth > 8) return value;
  if (typeof value === "string") {
    return substituteTemplateString(value, validatedParams);
  }
  if (Array.isArray(value)) {
    return value.map(item => substituteTemplateValue(item, validatedParams, depth + 1));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_PARAM_KEYS.has(k)) continue;
      out[k] = substituteTemplateValue(v, validatedParams, depth + 1);
    }
    return { ...out };
  }
  return value;
}

export function assertReplayUrlAllowed(rawUrl: string, allowPrivateNetwork?: boolean): URL {
  const allowPrivate = allowPrivateNetwork === true;
  try {
    assertNavigableUrl(rawUrl, { allowPrivateNetwork: allowPrivate });
  } catch (err: unknown) {
    throw new ReplaySecurityError(
      "ssrf_blocked",
      err instanceof Error ? err.message : String(err ?? "Blocked URL")
    );
  }
  const parsed = new URL(rawUrl);
  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "http:" && protocol !== "https:") {
    throw new ReplaySecurityError(
      "ssrf_blocked",
      `HTTP replay only permits http/https URLs (got ${protocol})`
    );
  }
  const classification = classifySsrfHost(parsed.hostname);
  if (classification.kind === "metadata") {
    throw new ReplaySecurityError(
      "ssrf_blocked",
      `SSRF guard blocked metadata endpoint: ${safeUrl(rawUrl)}`
    );
  }
  if (classification.kind === "private" && !allowPrivate) {
    throw new ReplaySecurityError(
      "ssrf_blocked",
      `SSRF guard blocked private/loopback address: ${safeUrl(rawUrl)}`
    );
  }
  return parsed;
}

export function assertWriteConsent(method: string, url: string, allowWrite?: boolean): string {
  const upper = (method || "GET").trim().toUpperCase();
  if (!SAFE_READ_METHODS.has(upper) && allowWrite !== true) {
    throw new ReplaySecurityError(
      "write_consent_required",
      `Blocked mutating HTTP replay (${upper} ${safeUrl(url)}). Pass allowWrite=true to authorize write requests.`
    );
  }
  return upper;
}

export function checkResponseShapeDrift(
  step: BrowserRecordedHttpStep,
  status: number,
  bodyText: string
): { driftDetected: boolean; driftReason?: string; topLevelKeys?: string[] } {
  const expectedClass = step.expectedStatusClass;
  if (typeof expectedClass === "number" && Number.isInteger(expectedClass)) {
    const actualClass = Math.floor(status / 100);
    if (actualClass !== expectedClass) {
      return {
        driftDetected: true,
        driftReason: `HTTP status class drift: expected ${expectedClass}xx, got ${status}`
      };
    }
  } else if (status < 200 || status >= 400) {
    return {
      driftDetected: true,
      driftReason: `Unexpected HTTP status ${status}`
    };
  }

  let topLevelKeys: string[] | undefined;
  const trimmed = bodyText.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        topLevelKeys = Object.keys(parsed as Record<string, unknown>).slice(0, 64);
      }
    } catch {
      // Not valid JSON
    }
  }

  if (Array.isArray(step.expectedTopLevelKeys) && step.expectedTopLevelKeys.length > 0) {
    if (!topLevelKeys) {
      return {
        driftDetected: true,
        driftReason: "Response shape drift: expected JSON object but received non-object body"
      };
    }
    const keySet = new Set(topLevelKeys);
    const missing = step.expectedTopLevelKeys.filter(k => !keySet.has(k));
    if (missing.length > 0) {
      return {
        driftDetected: true,
        driftReason: `Response shape drift: missing expected top-level key(s): ${missing.join(", ")}`,
        topLevelKeys
      };
    }
  }

  return { driftDetected: false, topLevelKeys };
}

function resolveHttpStep(
  step: BrowserRecordedHttpStep,
  validatedParams: Map<string, string>,
  allowWrite?: boolean,
  allowPrivateNetwork?: boolean
): {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
} {
  const resolvedUrl = substituteTemplateString(step.urlTemplate, validatedParams, {
    encodeUriComponent: true
  });
  assertReplayUrlAllowed(resolvedUrl, allowPrivateNetwork);
  const method = assertWriteConsent(step.method, resolvedUrl, allowWrite);

  const headers: Record<string, string> = {};
  if (step.headers) {
    for (const [k, v] of Object.entries(step.headers)) {
      if (FORBIDDEN_PARAM_KEYS.has(k)) {
        throw new ReplaySecurityError("invalid_param", `Forbidden HTTP header key: ${k}`);
      }
      if (/[\r\n\0]/.test(k) || !VALID_HEADER_NAME_RE.test(k)) {
        throw new ReplaySecurityError("invalid_param", `Invalid HTTP header name: ${k}`);
      }
      const lower = k.toLowerCase();
      if (FORBIDDEN_HEADER_NAMES.has(lower) || FORBIDDEN_HEADER_PREFIX_RE.test(lower)) {
        throw new ReplaySecurityError("invalid_param", `Forbidden HTTP header in replay step: ${k}`);
      }
      const substituted = substituteTemplateString(v, validatedParams);
      if (/[\r\n\0]/.test(substituted)) {
        throw new ReplaySecurityError(
          "invalid_param",
          `HTTP header "${k}" value contains disallowed control characters`
        );
      }
      headers[k] = substituted;
    }
  }

  let body: string | undefined;
  if (step.bodyTemplate !== undefined && !SAFE_READ_METHODS.has(method)) {
    const existingCtKey = Object.keys(headers).find(k => k.toLowerCase() === "content-type");
    const contentType = existingCtKey ? headers[existingCtKey]!.toLowerCase() : "application/json";
    const isJsonBody = !existingCtKey || contentType.includes("json");

    if (typeof step.bodyTemplate === "string") {
      if (isJsonBody) {
        try {
          const parsed = JSON.parse(step.bodyTemplate) as unknown;
          const resolvedObj = substituteTemplateValue(parsed, validatedParams);
          body = JSON.stringify(resolvedObj);
        } catch {
          body = substituteTemplateString(step.bodyTemplate, validatedParams, { jsonEscape: true });
        }
      } else {
        body = substituteTemplateString(step.bodyTemplate, validatedParams);
      }
    } else {
      const resolvedBody = substituteTemplateValue(step.bodyTemplate, validatedParams);
      body = JSON.stringify(resolvedBody);
    }
    if (!existingCtKey) {
      headers["content-type"] = "application/json";
    }
  }

  return { method, url: resolvedUrl, headers, body };
}

async function fetchCookieHeaderFromCdp(
  targetUrl: string,
  send?: CdpSendFn
): Promise<string | undefined> {
  if (!send) return undefined;
  try {
    const res = await send("Network.getCookies", { urls: [targetUrl] }, 3000);
    const cookies = Array.isArray(res?.cookies) ? res.cookies : [];
    const pairs: string[] = [];
    for (const c of cookies) {
      const name = typeof c.name === "string" ? c.name : "";
      const value = typeof c.value === "string" ? c.value : "";
      if (name) pairs.push(`${name}=${value}`);
    }
    return pairs.length > 0 ? pairs.join("; ") : undefined;
  } catch {
    return undefined;
  }
}

async function runDirectHttpStep(
  index: number,
  step: BrowserRecordedHttpStep,
  resolved: { method: string; url: string; headers: Record<string, string>; body?: string },
  options: {
    allowPrivateNetwork?: boolean;
    timeoutMs: number;
    send?: CdpSendFn;
    fetchImpl: typeof fetch;
  }
): Promise<BrowserReplayHttpStepResult> {
  const initialOrigin = new URL(resolved.url).origin;
  let currentUrl = resolved.url;
  let currentMethod = resolved.method;
  let currentBody = resolved.body;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    assertReplayUrlAllowed(currentUrl, options.allowPrivateNetwork);
    const isCrossOrigin = new URL(currentUrl).origin !== initialOrigin;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(resolved.headers)) {
      if (isCrossOrigin && CROSS_ORIGIN_STRIP_HEADERS.has(k.toLowerCase())) {
        continue;
      }
      headers[k] = v;
    }
    if (!isCrossOrigin) {
      const cookieHeader = await fetchCookieHeaderFromCdp(currentUrl, options.send);
      if (cookieHeader) {
        headers.cookie = cookieHeader;
      }
    }

    const resp = await options.fetchImpl(currentUrl, {
      method: currentMethod,
      headers,
      ...(currentBody !== undefined ? { body: currentBody } : {}),
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeoutMs)
    });

    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get("location");
      if (loc) {
        if (hop >= MAX_REDIRECTS) {
          throw new Error(`Exceeded maximum redirects (${MAX_REDIRECTS}) during HTTP replay`);
        }
        const nextUrl = new URL(loc, currentUrl).toString();
        assertReplayUrlAllowed(nextUrl, options.allowPrivateNetwork);
        currentUrl = nextUrl;
        if (resp.status === 303 || ((resp.status === 301 || resp.status === 302) && currentMethod === "POST")) {
          currentMethod = "GET";
          currentBody = undefined;
        }
        continue;
      }
    }

    const bodyText = await resp.text();
    const drift = checkResponseShapeDrift(step, resp.status, bodyText);
    return {
      index,
      method: currentMethod,
      url: safeUrl(currentUrl),
      status: resp.status,
      ok: !drift.driftDetected,
      tierUsed: "direct_http",
      driftDetected: drift.driftDetected,
      ...(drift.driftReason ? { driftReason: drift.driftReason } : {}),
      responseSummary: safeDiagnosticText(bodyText).slice(0, MAX_RESPONSE_SUMMARY_CHARS),
      ...(drift.topLevelKeys ? { topLevelKeys: drift.topLevelKeys } : {})
    };
  }

  throw new Error(`Exceeded maximum redirects (${MAX_REDIRECTS}) during HTTP replay`);
}

async function runInPageFetchStep(
  index: number,
  step: BrowserRecordedHttpStep,
  resolved: { method: string; url: string; headers: Record<string, string>; body?: string },
  send: CdpSendFn,
  timeoutMs: number,
  allowPrivateNetwork?: boolean
): Promise<BrowserReplayHttpStepResult> {
  const expr = `(async (url, method, headers, body) => {
    try {
      const res = await fetch(url, {
        method,
        headers,
        credentials: 'include',
        redirect: 'manual',
        ...(body !== undefined ? { body } : {})
      });
      if (res.type === 'opaqueredirect' || res.status === 0) {
        return { ok: true, opaqueRedirect: true, type: res.type, status: res.status, text: '', finalUrl: res.url || url };
      }
      const text = await res.text();
      return { ok: true, type: res.type, status: res.status, text: text.slice(0, 16384), finalUrl: res.url || url };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  })(${JSON.stringify(resolved.url)}, ${JSON.stringify(resolved.method)}, ${JSON.stringify(resolved.headers)}, ${resolved.body !== undefined ? JSON.stringify(resolved.body) : "undefined"})`;

  const evalRes = await send(
    "Runtime.evaluate",
    {
      expression: expr,
      awaitPromise: true,
      returnByValue: true
    },
    timeoutMs + 2000
  );
  const val = asCdpRecord(evalRes?.result?.value);
  if (val.ok !== true) {
    throw new Error(typeof val.error === "string" ? val.error : "In-page fetch failed");
  }
  const status = typeof val.status === "number" ? val.status : 0;
  if (val.opaqueRedirect === true || val.type === "opaqueredirect" || status === 0) {
    throw new ReplaySecurityError(
      "ssrf_blocked",
      `In-page fetch blocked opaque redirect for ${safeUrl(resolved.url)}`
    );
  }
  const bodyText = typeof val.text === "string" ? val.text : "";
  const finalUrl = typeof val.finalUrl === "string" && val.finalUrl ? val.finalUrl : resolved.url;
  assertReplayUrlAllowed(finalUrl, allowPrivateNetwork);
  const drift = checkResponseShapeDrift(step, status, bodyText);

  return {
    index,
    method: resolved.method,
    url: safeUrl(finalUrl),
    status,
    ok: !drift.driftDetected,
    tierUsed: "in_page_fetch",
    driftDetected: drift.driftDetected,
    ...(drift.driftReason ? { driftReason: drift.driftReason } : {}),
    responseSummary: safeDiagnosticText(bodyText).slice(0, MAX_RESPONSE_SUMMARY_CHARS),
    ...(drift.topLevelKeys ? { topLevelKeys: drift.topLevelKeys } : {})
  };
}

function resolveBrowserStepsWithParams(
  steps: BrowserStep[],
  validatedParams: Map<string, string>
): BrowserStep[] {
  return steps.map(step => {
    switch (step.action) {
      case "navigate":
        return { ...step, url: substituteTemplateString(step.url, validatedParams, { encodeUriComponent: true }) };
      case "type":
        return { ...step, text: substituteTemplateString(step.text, validatedParams) };
      case "wait":
        return {
          ...step,
          ...(step.text ? { text: substituteTemplateString(step.text, validatedParams) } : {}),
          ...(step.textGone ? { textGone: substituteTemplateString(step.textGone, validatedParams) } : {}),
          ...(step.urlContains ? { urlContains: substituteTemplateString(step.urlContains, validatedParams) } : {})
        };
      default:
        return step;
    }
  });
}

export interface BrowserHttpReplayContext {
  send?: CdpSendFn;
  hasReadySession?: () => boolean;
  driver?: BrowserWorkflowDriver;
  fetchImpl?: typeof fetch;
}

export async function executeHttpFirstReplay(
  params: BrowserReplayFlowParams,
  ctx: BrowserHttpReplayContext = {}
): Promise<BrowserReplayFlowResult> {
  const started = Date.now();
  const validatedParams = validateReplayParams(params.params);
  const httpSteps = Array.isArray(params.httpSteps) ? params.httpSteps : [];
  const browserSteps = Array.isArray(params.browserSteps) ? params.browserSteps : [];

  if (httpSteps.length === 0 && browserSteps.length === 0) {
    throw new Error("browser_replay_flow requires at least one httpSteps or browserSteps entry");
  }

  const timeoutMs =
    typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs)
      ? Math.min(Math.max(Math.trunc(params.timeoutMs), 500), 60_000)
      : DEFAULT_HTTP_TIMEOUT_MS;
  const fetchImpl = ctx.fetchImpl ?? fetch;

  // Validate all HTTP steps (SSRF + write-consent + slot substitution) up front before executing any tier.
  const resolvedSteps = httpSteps.map(step =>
    resolveHttpStep(step, validatedParams, params.allowWrite, params.allowPrivateNetwork)
  );

  let lastSteps: BrowserReplayHttpStepResult[] = [];
  let driftDetected = false;
  let fallbackReason: string | undefined;

  if (resolvedSteps.length > 0) {
    // Tier 1: Direct HTTP with CDP cookie jar + SSRF guard
    const tier1Results: BrowserReplayHttpStepResult[] = [];
    let tier1Failed = false;
    let tier1MutatingCommitted = false;
    try {
      for (let i = 0; i < resolvedSteps.length; i++) {
        const res = await runDirectHttpStep(i, httpSteps[i]!, resolvedSteps[i]!, {
          allowPrivateNetwork: params.allowPrivateNetwork,
          timeoutMs,
          send: ctx.hasReadySession?.() ? ctx.send : undefined,
          fetchImpl
        });
        tier1Results.push(res);
        if (!res.ok) {
          tier1Failed = true;
          driftDetected = res.driftDetected;
          fallbackReason = res.driftReason || `Tier 1 direct_http step ${i} failed (status ${res.status})`;
          break;
        }
        if (!SAFE_READ_METHODS.has(resolvedSteps[i]!.method)) {
          tier1MutatingCommitted = true;
        }
      }
    } catch (err: unknown) {
      if (err instanceof ReplaySecurityError) {
        throw err;
      }
      tier1Failed = true;
      fallbackReason = `Tier 1 direct_http error: ${err instanceof Error ? err.message : String(err)}`;
    }
    lastSteps = tier1Results;

    if (!tier1Failed) {
      return {
        ok: true,
        tierUsed: "direct_http",
        driftDetected: false,
        steps: tier1Results,
        elapsedMs: Date.now() - started
      };
    }

    if (tier1MutatingCommitted) {
      return {
        ok: false,
        tierUsed: "direct_http",
        driftDetected,
        fallbackReason: `${fallbackReason || "Tier 1 direct_http failed"} (automatic fallback refused: a mutating HTTP step already succeeded)`,
        steps: lastSteps,
        elapsedMs: Date.now() - started
      };
    }

    // Tier 2: In-Page fetch() fallback (same-origin session & CSRF cookies)
    if (params.allowInPageFallback !== false && ctx.send) {
      const tier2Results: BrowserReplayHttpStepResult[] = [];
      let tier2Failed = false;
      let tier2MutatingCommitted = false;
      try {
        if (ctx.driver && !ctx.hasReadySession?.()) {
          await ctx.driver.ensureBrowser();
        }
        for (let i = 0; i < resolvedSteps.length; i++) {
          const res = await runInPageFetchStep(
            i,
            httpSteps[i]!,
            resolvedSteps[i]!,
            ctx.send,
            timeoutMs,
            params.allowPrivateNetwork
          );
          tier2Results.push(res);
          if (!res.ok) {
            tier2Failed = true;
            driftDetected = res.driftDetected;
            fallbackReason = res.driftReason || `Tier 2 in_page_fetch step ${i} failed (status ${res.status})`;
            break;
          }
          if (!SAFE_READ_METHODS.has(resolvedSteps[i]!.method)) {
            tier2MutatingCommitted = true;
          }
        }
      } catch (err: unknown) {
        if (err instanceof ReplaySecurityError) {
          throw err;
        }
        tier2Failed = true;
        fallbackReason = `Tier 2 in_page_fetch error: ${err instanceof Error ? err.message : String(err)}`;
      }
      if (tier2Results.length > 0) {
        lastSteps = tier2Results;
      }
      if (!tier2Failed) {
        return {
          ok: true,
          tierUsed: "in_page_fetch",
          driftDetected: false,
          fallbackReason,
          steps: tier2Results,
          elapsedMs: Date.now() - started
        };
      }
      if (tier2MutatingCommitted) {
        return {
          ok: false,
          tierUsed: "in_page_fetch",
          driftDetected,
          fallbackReason: `${fallbackReason || "Tier 2 in_page_fetch failed"} (automatic fallback refused: a mutating HTTP step already succeeded)`,
          steps: lastSteps,
          elapsedMs: Date.now() - started
        };
      }
    }
  }

  // Tier 3: Full Browser Replay Fallback
  if (browserSteps.length > 0 && ctx.driver) {
    const resolvedBrowserSteps = resolveBrowserStepsWithParams(browserSteps, validatedParams);
    const browserResult = await executeBrowserSteps(
      {
        steps: resolvedBrowserSteps,
        observe: params.observe ?? "compact"
      },
      ctx.driver
    );
    return {
      ok: browserResult.ok,
      tierUsed: "browser_steps",
      driftDetected,
      ...(fallbackReason ? { fallbackReason } : {}),
      steps: lastSteps,
      browserResult,
      elapsedMs: Date.now() - started
    };
  }

  return {
    ok: false,
    tierUsed: lastSteps[0]?.tierUsed ?? "direct_http",
    driftDetected,
    fallbackReason: fallbackReason || "HTTP replay failed and no browserSteps fallback was provided",
    steps: lastSteps,
    elapsedMs: Date.now() - started
  };
}

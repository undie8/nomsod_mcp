import type { BrowserConsoleLog, BrowserDialogInfo } from "../shared/browser-types.js";
import { safeUrl } from "./browser-chrome-discovery.js";
import { isTextualMimeType } from "./browser-helpers.js";

export type BrowserNetworkRecord = {
  requestId: string;
  method?: string;
  url: string;
  type?: string;
  mimeType?: string;
  status?: number;
  error?: string;
  timestamp: number;
  body?: string;
  bodyTruncated?: boolean;
};

export function safeDiagnosticText(raw: string): string {
  return String(raw || "").slice(0, 1500)
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+/gi, "$1[REDACTED]")
    .replace(/(Basic\s+)[A-Za-z0-9+/=]+/gi, "$1[REDACTED]")
    .replace(/((?:access_token|refresh_token|id_token|api[_-]?key|client_secret|password|authorization|cookie)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[REDACTED]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,})\b/g, "[SECRET REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[JWT REDACTED]");
}

type CdpRecord = Record<string, unknown>;

function asRecord(value: unknown): CdpRecord | undefined {
  return value && typeof value === "object" ? (value as CdpRecord) : undefined;
}

export interface BrowserDiagnosticsSink {
  on(method: string, callback: (params: CdpRecord) => void): () => void;
  setActiveDialog(dialog: BrowserDialogInfo | null): void;
  onTargetDetached(sessionId?: string): void;
  onTargetDestroyed(targetId?: string): void;
  clearInflightRequests(): void;
  setInflightRequest(requestId: string, now: number): void;
  deleteInflightRequest(requestId: string): void;
  touchNetworkActivity(now: number): void;
  rememberRequest(requestId: string, change: Record<string, unknown>): void;
  pushConsoleLog(entry: BrowserConsoleLog, isError: boolean): void;
}

export function bindBrowserDiagnostics(sink: BrowserDiagnosticsSink): void {
  sink.on("Page.javascriptDialogOpening", (params) => {
    sink.setActiveDialog({
      type: String(params?.type || "alert"),
      message: safeDiagnosticText(String(params?.message || "")),
      ...(typeof params?.defaultPrompt === "string" && params.defaultPrompt.length > 0
        ? { defaultPrompt: safeDiagnosticText(params.defaultPrompt) }
        : {}),
      ...(typeof params?.url === "string" && params.url
        ? { url: safeUrl(params.url) }
        : {}),
      timestamp: Date.now()
    });
  });
  sink.on("Page.javascriptDialogClosed", () => {
    sink.setActiveDialog(null);
  });
  sink.on("Target.detachedFromTarget", (params) => {
    sink.onTargetDetached(typeof params?.sessionId === "string" ? params.sessionId : undefined);
  });
  sink.on("Target.targetDestroyed", (params) => {
    sink.onTargetDestroyed(typeof params?.targetId === "string" ? params.targetId : undefined);
  });
  sink.on("Page.frameNavigated", (params) => {
    const frame = asRecord(params?.frame);
    if (!frame?.parentId) {
      sink.clearInflightRequests();
    }
  });
  sink.on("Runtime.consoleAPICalled", (params) => {
    const type: BrowserConsoleLog["type"] =
      params.type === "error" ? "error" : params.type === "warning" ? "warn" : "log";
    const args = Array.isArray(params.args) ? params.args : [];
    const message = args
      .map((item) => {
        const a = asRecord(item);
        return a?.value === undefined ? String(a?.description || "") : String(a.value);
      })
      .join(" ");
    sink.pushConsoleLog(
      { type, text: safeDiagnosticText(message), timestamp: Date.now() },
      type === "error"
    );
  });
  sink.on("Runtime.exceptionThrown", (params) => {
    const details = asRecord(params.exceptionDetails);
    const exception = asRecord(details?.exception);
    const message = String(exception?.description || details?.text || "Unknown exception");
    sink.pushConsoleLog(
      { type: "error", text: safeDiagnosticText(message), timestamp: Date.now() },
      true
    );
  });
  sink.on("Network.requestWillBeSent", (params) => {
    const requestId = String(params.requestId || "");
    if (!requestId) return;
    const now = Date.now();
    const request = asRecord(params.request);
    sink.setInflightRequest(requestId, now);
    sink.touchNetworkActivity(now);
    sink.rememberRequest(requestId, {
      url: safeUrl(String(request?.url || "")),
      method: typeof request?.method === "string" ? request.method : "GET",
      type: typeof params.type === "string" ? params.type : "Other",
      timestamp: now
    });
  });
  sink.on("Network.responseReceived", (params) => {
    const requestId = String(params.requestId || "");
    if (!requestId) return;
    const response = asRecord(params.response);
    sink.touchNetworkActivity(Date.now());
    sink.rememberRequest(requestId, {
      url: safeUrl(String(response?.url || "")),
      status: typeof response?.status === "number" ? response.status : undefined,
      mimeType: typeof response?.mimeType === "string" ? response.mimeType : undefined,
      type: typeof params.type === "string" ? params.type : "Other"
    });
  });
  sink.on("Network.loadingFinished", (params) => {
    const requestId = String(params.requestId || "");
    if (!requestId) return;
    sink.deleteInflightRequest(requestId);
    sink.touchNetworkActivity(Date.now());
  });
  sink.on("Network.loadingFailed", (params) => {
    const requestId = String(params.requestId || "");
    if (!requestId) return;
    sink.deleteInflightRequest(requestId);
    sink.touchNetworkActivity(Date.now());
    sink.rememberRequest(requestId, {
      error: safeDiagnosticText(String(params.errorText || "Network loading failed")).slice(0, 250)
    });
  });
}

export async function collectNetworkMessages(
  networkRequests: BrowserNetworkRecord[],
  params: {
    failuresOnly?: boolean;
    limit?: number;
    includeBodies?: boolean;
    maxBodyBytes?: number;
  },
  send: (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>
): Promise<{ count: number; requests: BrowserNetworkRecord[] }> {
  const requests = params.failuresOnly
    ? networkRequests.filter(x => (x.status ?? 0) >= 400 || Boolean(x.error))
    : networkRequests;
  const limit = Math.min(Math.max(params.limit || 50, 1), 200);
  const sliced = requests.slice(-limit).map(item => ({ ...item }));

  if (params.includeBodies) {
    const rawMax =
      typeof params.maxBodyBytes === "number" && Number.isFinite(params.maxBodyBytes)
        ? params.maxBodyBytes
        : 4096;
    const maxBodyBytes = Math.min(Math.max(Math.trunc(rawMax), 256), 16_384);
    const maxBodiesToFetch = 20;
    let fetched = 0;
    for (let i = sliced.length - 1; i >= 0 && fetched < maxBodiesToFetch; i -= 1) {
      const rec = sliced[i];
      if (!rec.requestId || rec.error || !isTextualMimeType(rec.mimeType, rec.type)) {
        continue;
      }
      fetched += 1;
      try {
        const bodyRes = asRecord(await send("Network.getResponseBody", { requestId: rec.requestId }, 3000));
        if (bodyRes && !bodyRes.base64Encoded && typeof bodyRes.body === "string") {
          const preCap = Math.max(maxBodyBytes * 4, 65_536);
          const wasPreCapped = bodyRes.body.length > preCap;
          const safe = safeDiagnosticText(wasPreCapped ? bodyRes.body.slice(0, preCap) : bodyRes.body);
          rec.bodyTruncated = wasPreCapped || safe.length > maxBodyBytes;
          rec.body = safe.slice(0, maxBodyBytes);
        }
      } catch {
        // Response body may have been evicted by Chromium or unavailable for redirects/preflights.
      }
    }
  }

  return { count: requests.length, requests: sliced };
}

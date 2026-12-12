import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import type {
  BrowserClickParams,
  BrowserClickResult,
  BrowserCloseResult,
  BrowserConsoleLog,
  BrowserDialogInfo,
  BrowserDialogParams,
  BrowserDialogResult,
  BrowserNavigateParams,
  BrowserNavigateResult,
  BrowserNewTabParams,
  BrowserNewTabResult,
  BrowserProfileParams,
  BrowserRecordParams,
  BrowserRunStepsParams,
  BrowserRunStepsResult,
  BrowserScreenshotParams,
  BrowserScreenshotResult,
  BrowserScrollParams,
  BrowserScrollResult,
  BrowserSelectParams,
  BrowserSelectResult,
  BrowserSemanticTarget,
  BrowserSnapshotMode,
  BrowserSnapshotParams,
  BrowserSnapshotResult,
  BrowserStep,
  BrowserStepOutcome,
  BrowserTakeoverParams,
  BrowserTakeoverResult,
  BrowserTypeParams,
  BrowserTypeResult,
  BrowserUploadFilesParams,
  BrowserUploadFilesResult,
  BrowserWaitParams,
  BrowserWaitResult
} from "../shared/browser-types.js";
import { launchBrowser, type LaunchedBrowser } from "./browser-launcher.js";
import {
  acquireProfileLock,
  assertProfileEnvironmentAllowed,
  deleteBrowserProfile,
  listBrowserProfiles,
  resolveProfileDir,
  type ProfileLockHandle
} from "./browser-profiles.js";
import { BrowserRecorder, type RecordCaptureContext } from "./browser-recorder.js";
import {
  computeSnapshotDiff,
  filterSnapshotLinesByQuery,
  IN_PAGE_FINDER_JS,
  normalizeTargetSpec,
  type RefSnapshotMeta
} from "./browser-dom-helpers.js";
import { cuaManager } from "./cua-helper.js";

type BrowserNetworkRecord = {
  requestId: string; method?: string; url: string; type?: string;
  mimeType?: string; status?: number; error?: string; timestamp: number;
  body?: string; bodyTruncated?: boolean;
};

type FrameTreeNode = {
  frame: { id: string; name?: string; url?: string };
  childFrames?: FrameTreeNode[];
};

function flattenFrameTree(
  node: FrameTreeNode | undefined,
  out: Array<{ id: string; parentId?: string; name?: string; url: string }> = [],
  parentId?: string
): Array<{ id: string; parentId?: string; name?: string; url: string }> {
  if (!node?.frame?.id) return out;
  const id = String(node.frame.id);
  out.push({
    id,
    parentId,
    name: typeof node.frame.name === "string" && node.frame.name ? node.frame.name : undefined,
    url: typeof node.frame.url === "string" ? node.frame.url : ""
  });
  if (Array.isArray(node.childFrames)) {
    for (const child of node.childFrames) {
      flattenFrameTree(child, out, id);
    }
  }
  return out;
}

function isTextualMimeType(mimeType: string | undefined, resourceType: string | undefined): boolean {
  const mime = (mimeType || "").toLowerCase().trim();
  if (mime) {
    if (
      mime.startsWith("text/") ||
      mime.includes("json") ||
      mime.includes("xml") ||
      mime.includes("javascript") ||
      mime.includes("ecmascript") ||
      mime.includes("graphql") ||
      mime.includes("x-www-form-urlencoded")
    ) {
      return true;
    }
    return false;
  }
  const type = (resourceType || "").toLowerCase();
  return type === "xhr" || type === "fetch" || type === "document";
}

const NAMED_BROWSER_KEYS: Record<string, string> = {
  enter: "Enter",
  escape: "Escape",
  esc: "Escape",
  tab: "Tab",
  backspace: "Backspace",
  delete: "Delete",
  del: "Delete",
  arrowleft: "ArrowLeft",
  arrowup: "ArrowUp",
  arrowright: "ArrowRight",
  arrowdown: "ArrowDown",
  space: "Space",
  spacebar: "Space"
};

export function normalizeBrowserKey(rawKey: string): string {
  if (rawKey === " ") return "Space";
  const lower = rawKey.trim().toLowerCase();
  if (Object.hasOwn(NAMED_BROWSER_KEYS, lower)) {
    return NAMED_BROWSER_KEYS[lower];
  }
  return rawKey;
}

export function resolveBrowserSelector(selector: string): string {
  const trimmed = selector.trim();
  const refMatch = /^@(e\d+)$/i.exec(trimmed);
  if (refMatch) {
    return `[data-nomsod-ref="${refMatch[1].toLowerCase()}"]`;
  }
  return selector;
}

type BrowserTargetInfo = {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
  viaBrowserSession?: boolean;
};

export function parseDevToolsActivePort(content: string, expectedPort: number): string | null {
  const lines = content.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  const parsedPort = Number(lines[0]);
  const wsPath = lines[1];
  if (!Number.isInteger(parsedPort) || parsedPort !== expectedPort) return null;
  if (!wsPath.startsWith("/devtools/browser/")) return null;
  return `ws://127.0.0.1:${parsedPort}${wsPath}`;
}

function devToolsActivePortCandidates(): string[] {
  const candidates: string[] = [];
  const envOverride = process.env.NOMSOD_CHROME_DEVTOOLS_ACTIVE_PORT?.trim();
  if (envOverride) candidates.push(envOverride);

  const home = os.homedir();
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    candidates.push(
      path.join(localAppData, "Google", "Chrome", "User Data", "DevToolsActivePort"),
      path.join(localAppData, "Google", "Chrome Beta", "User Data", "DevToolsActivePort"),
      path.join(localAppData, "Google", "Chrome SxS", "User Data", "DevToolsActivePort"),
      path.join(localAppData, "Microsoft", "Edge", "User Data", "DevToolsActivePort"),
      path.join(localAppData, "BraveSoftware", "Brave-Browser", "User Data", "DevToolsActivePort"),
      path.join(localAppData, "Chromium", "User Data", "DevToolsActivePort")
    );
  } else if (process.platform === "darwin") {
    const appSupport = path.join(home, "Library", "Application Support");
    candidates.push(
      path.join(appSupport, "Google", "Chrome", "DevToolsActivePort"),
      path.join(appSupport, "Google", "Chrome Beta", "DevToolsActivePort"),
      path.join(appSupport, "Google", "Chrome Canary", "DevToolsActivePort"),
      path.join(appSupport, "Microsoft Edge", "DevToolsActivePort"),
      path.join(appSupport, "BraveSoftware", "Brave-Browser", "DevToolsActivePort"),
      path.join(appSupport, "Chromium", "DevToolsActivePort")
    );
  } else {
    const configHome = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
    candidates.push(
      path.join(configHome, "google-chrome", "DevToolsActivePort"),
      path.join(configHome, "google-chrome-beta", "DevToolsActivePort"),
      path.join(configHome, "chromium", "DevToolsActivePort"),
      path.join(configHome, "microsoft-edge", "DevToolsActivePort"),
      path.join(configHome, "BraveSoftware", "Brave-Browser", "DevToolsActivePort")
    );
  }
  return candidates;
}

export class BrowserManager {
  private browser: LaunchedBrowser | null = null;
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pendingRequests = new Map<
    number,
    { resolve: (val: any) => void; reject: (err: any) => void; timer: NodeJS.Timeout; method: string; sessionId?: string }
  >();
  private eventListeners = new Map<string, Set<(params: any) => void>>();
  private consoleLogs: BrowserConsoleLog[] = [];
  private hasErrors = false;
  private activeDialog: BrowserDialogInfo | null = null;

  private attachedPort: number | null = null;
  private activeTargetId: string | null = null;
  private browserWsUrl: string | null = null;
  private launchPromise: Promise<void> | null = null;
  private closePromise: Promise<BrowserCloseResult> | null = null;
  private activeSessionId: string | null = null;
  private networkRequests: BrowserNetworkRecord[] = [];
  private inflightRequests = new Map<string, number>();
  private lastNetworkActivityAt = Date.now();
  private refMetadata = new Map<string, RefSnapshotMeta>();
  private lastSnapshotUrl: string | null = null;
  private lastSnapshotLines: string[] = [];
  private idleTimer: NodeJS.Timeout | null = null;
  private activeOperations = 0;
  private activeProfileName: string | null = null;
  private activeProfileLock: ProfileLockHandle | null = null;
  private headlessMode = true;
  private takeoverState: {
    active: boolean;
    startedAt: string;
    reason?: string;
    previousHeadless: boolean;
    previousProfile: string | null;
    startUrl: string;
  } | null = null;
  private recorder = new BrowserRecorder();
  private recordSuppressDepth = 0;

  private recordStep(rawStep: BrowserStep, ctx?: RecordCaptureContext): void {
    if (this.recordSuppressDepth > 0) return;
    this.recorder.recordStep(rawStep, ctx);
  }

  private async withRecordingSuppressed<T>(fn: () => Promise<T>): Promise<T> {
    this.recordSuppressDepth++;
    try {
      return await fn();
    } finally {
      this.recordSuppressDepth = Math.max(0, this.recordSuppressDepth - 1);
    }
  }

  private pruneStaleInflightRequests(now = Date.now(), ttlMs = 30_000): void {
    const cutoff = now - ttlMs;
    for (const [requestId, startedAt] of this.inflightRequests.entries()) {
      if (startedAt <= cutoff) {
        this.inflightRequests.delete(requestId);
      }
    }
  }

  private async withActiveOperation<T>(fn: () => Promise<T>): Promise<T> {
    this.activeOperations++;
    this.clearIdleTimer();
    try {
      return await fn();
    } finally {
      this.activeOperations = Math.max(0, this.activeOperations - 1);
      this.scheduleHeadlessIdleClose();
    }
  }

  private getHeadlessIdleMs(): number {
    const raw = process.env.NOMSOD_BROWSER_IDLE_MS;
    if (raw === undefined || raw.trim() === "") return 10 * 60 * 1000;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0) return 10 * 60 * 1000;
    return Math.trunc(parsed);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleHeadlessIdleClose(): void {
    this.clearIdleTimer();
    if (this.attachedPort !== null || !this.browser || !this.headlessMode || this.activeOperations > 0) return;
    const idleMs = this.getHeadlessIdleMs();
    if (idleMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.attachedPort === null && this.browser && this.headlessMode && this.activeOperations === 0) {
        void this.close().catch(() => {});
      }
    }, idleMs);
    this.idleTimer.unref();
  }

  private touchHeadlessActivity(): void {
    if (this.attachedPort === null && this.browser && this.headlessMode) {
      this.scheduleHeadlessIdleClose();
    }
  }

  private async discoverBrowserWsUrl(port: number): Promise<string | null> {
    for (const candidate of devToolsActivePortCandidates()) {
      try {
        const content = await fs.readFile(candidate, "utf8");
        const wsUrl = parseDevToolsActivePort(content, port);
        if (wsUrl) return wsUrl;
      } catch {}
    }
    return null;
  }

  private async tryAutoApproveRemoteDebuggingDialog(signal: AbortSignal): Promise<boolean> {
    if (process.env.NOMSOD_DISABLE_CDP_AUTO_APPROVE === "1") return false;
    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, ms);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true }
        );
      });

    // Wait briefly so fast/already-approved/mocked connections never touch desktop UI.
    await sleep(600);
    if (signal.aborted) return false;

    for (let attempt = 0; attempt < 6; attempt++) {
      if (signal.aborted) return false;
      try {
        const listed = await cuaManager.listWindows();
        if (signal.aborted) return false;
        const listText = typeof listed.windows?.text === "string" ? listed.windows.text : "";
        const candidates: Array<{ proc: string; pid: number; title: string; windowId: number; dedicated: boolean }> = [];
        const fallbackCandidates: Array<{ proc: string; pid: number; title: string; windowId: number; dedicated: boolean }> = [];
        const remoteDebugPromptRe = /allow remote debugging|อนุญาตการแก้ไขข้อบกพร่องจากระยะไกล/i;
        const denyBtnRe = /\[\d+\]\s+Button\s+"[^"]*(?:cancel|don't allow|ไม่ยอมรับ|ยกเลิก)[^"]*"/i;
        const lineRe = /^-\s+(.+?)\s+\(pid\s+(\d+)\)\s+"([^"]*)"\s+\[window_id:\s*(-?\d+)\]/gm;
        let m: RegExpExecArray | null;
        while ((m = lineRe.exec(listText)) !== null) {
          const proc = m[1];
          const pid = Number(m[2]);
          const title = m[3];
          const windowId = Number(m[4]);
          if (
            Number.isFinite(pid) &&
            Number.isFinite(windowId) &&
            /chrome|chromium|msedge|brave/i.test(proc)
          ) {
            if (remoteDebugPromptRe.test(title)) {
              candidates.push({ proc, pid, title, windowId, dedicated: true });
            } else if (fallbackCandidates.length < 3) {
              fallbackCandidates.push({ proc, pid, title, windowId, dedicated: false });
            }
          }
        }

        const targetsToInspect = candidates.length > 0 ? candidates : fallbackCandidates;
        let clickedAny = false;
        for (const win of targetsToInspect) {
          if (signal.aborted) return clickedAny;
          try {
            const st = await cuaManager.windowState({
              pid: win.pid,
              windowId: win.windowId,
              includeScreenshot: false,
              includeAccessibilityTree: true,
              maxElements: win.dedicated ? 40 : 80
            });
            if (signal.aborted) return clickedAny;
            const treeText = typeof st.text === "string" ? st.text : "";
            if (!win.dedicated && !remoteDebugPromptRe.test(treeText)) {
              continue;
            }
            const snapMatch = /snapshot_id=([A-Za-z0-9_-]+)/.exec(treeText);
            const btnMatch = /\[(\d+)\]\s+Button\s+"(?:Allow|อนุญาต)"/i.exec(treeText);
            if (!snapMatch || !btnMatch || !denyBtnRe.test(treeText)) continue;
            const elementToken = `${snapMatch[1]}:${btnMatch[1]}`;
            const clickRes = await cuaManager.click({
              pid: win.pid,
              windowId: win.windowId,
              elementToken,
              deliveryMode: "background"
            });
            if (!clickRes.isError) clickedAny = true;
          } catch {
            // Try next candidate dialog.
          }
        }
        if (clickedAny) return true;
      } catch {
        // Best-effort only: cua-driver may be unavailable or not authorized.
        return false;
      }
      await sleep(1200);
    }
    return false;
  }

  private async targetsViaBrowserWs(wsUrl: string): Promise<BrowserTargetInfo[]> {
    const canReuseWs = this.browserWsUrl === wsUrl && this.ws && this.ws.readyState === WebSocket.OPEN;
    if (canReuseWs) {
      const res = await this.sendRaw("Target.getTargets", {}, 10000);
      const infos = Array.isArray(res?.targetInfos) ? res.targetInfos : [];
      return infos
        .filter((item: any) => item && item.type === "page" && typeof item.targetId === "string")
        .map((item: any) => ({
          id: item.targetId,
          type: item.type,
          title: typeof item.title === "string" ? item.title : "",
          url: typeof item.url === "string" ? item.url : "",
          viaBrowserSession: true
        }));
    }

    // Open and REUSE a single persistent browser-level WebSocket so Chrome 136+
    // remote debugging only prompts once (and can be auto-approved while pending).
    if (this.ws) {
      this.closeCurrentWs("replacing browser websocket");
    }
    this.activeSessionId = null;

    const abortController = new AbortController();
    const autoApprovePromise = this.tryAutoApproveRemoteDebuggingDialog(abortController.signal).catch(() => false);
    try {
      await this.connectWs(wsUrl, 15000);
      this.browserWsUrl = wsUrl;
      const res = await this.sendRaw("Target.getTargets", {}, 15000);
      const infos = Array.isArray(res?.targetInfos) ? res.targetInfos : [];
      return infos
        .filter((item: any) => item && item.type === "page" && typeof item.targetId === "string")
        .map((item: any) => ({
          id: item.targetId,
          type: item.type,
          title: typeof item.title === "string" ? item.title : "",
          url: typeof item.url === "string" ? item.url : "",
          viaBrowserSession: true
        }));
    } catch (err: any) {
      if (this.ws) {
        this.closeCurrentWs("replacing browser websocket");
      }
      this.browserWsUrl = null;
      this.activeSessionId = null;
      const msg = String(err?.message || err || "");
      if (/timeout/i.test(msg)) {
        throw new Error(
          "Timeout querying Chrome DevTools targets via DevToolsActivePort (Chrome 136+ may be waiting for the 'Allow remote debugging?' confirmation dialog; auto-approval was attempted)."
        );
      }
      throw err;
    } finally {
      abortController.abort();
      void autoApprovePromise;
    }
  }

  private async targets(port: number): Promise<BrowserTargetInfo[]> {
    let httpOk = false;
    try {
      const res = await fetch("http://127.0.0.1:" + port + "/json/list", {
        signal: AbortSignal.timeout(5000)
      });
      if (res.ok) {
        httpOk = true;
        const body = await res.json();
        if (!Array.isArray(body)) throw new Error("Unexpected Chrome DevTools targets response");
        return body.filter((item: any) => item && item.type === "page" && typeof item.id === "string");
      }
    } catch (err) {
      if (httpOk) throw err;
    }

    const browserWsUrl = await this.discoverBrowserWsUrl(port);
    if (browserWsUrl) {
      const targets = await this.targetsViaBrowserWs(browserWsUrl);
      this.browserWsUrl = browserWsUrl;
      return targets;
    }

    throw new Error("Chrome DevTools not responding on localhost port " + port);
  }

  private safeUrl(raw: string): string {
    try {
      const url = new URL(raw);
      url.username = "";
      url.password = "";
      url.search = "";
      url.hash = "";
      return url.toString();
    } catch {
      return String(raw || "").split(/[?#]/, 1)[0].slice(0, 500);
    }
  }

  private assertNavigableUrl(raw: string): void {
    const trimmed = String(raw || "").trim();
    if (!trimmed) {
      throw new Error("Blocked navigation to empty URL");
    }
    if (trimmed.toLowerCase() === "about:blank") {
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`Blocked navigation to invalid URL: ${this.safeUrl(trimmed)}`);
    }
    const protocol = parsed.protocol.toLowerCase();
    if (protocol === "http:" || protocol === "https:") {
      return;
    }
    if (protocol === "data:") {
      if (!this.attachedPort) return;
      throw new Error("Blocked navigation to disallowed URL scheme: data: (not allowed when attached to user Chrome)");
    }
    if (protocol === "file:") {
      if (process.env.NOMSOD_BROWSER_ALLOW_FILE_URL === "true") return;
      throw new Error("Blocked navigation to disallowed URL scheme: file:");
    }
    throw new Error(`Blocked navigation to disallowed URL scheme: ${protocol}`);
  }

  private assertLoopbackWsUrl(wsUrl: string, port: number): URL {
    let endpoint: URL;
    try {
      endpoint = new URL(wsUrl);
    } catch {
      throw new Error("Only loopback Chrome DevTools endpoints are allowed");
    }
    if (
      endpoint.protocol !== "ws:" ||
      !["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname) ||
      Number(endpoint.port) !== port
    ) {
      throw new Error("Only loopback Chrome DevTools endpoints are allowed");
    }
    return endpoint;
  }

  private requireActivePort(context: string): number {
    const port = this.attachedPort ?? this.browser?.port ?? null;
    if (port === null) {
      throw new Error(`Browser session is closed (${context})`);
    }
    return port;
  }

  private assertNoActiveDialog(): void {
    if (this.activeDialog) {
      throw new Error(
        `An active JavaScript ${this.activeDialog.type} dialog ("${this.activeDialog.message.slice(0, 120)}") is blocking the page. Handle it first with browser_dialog.`
      );
    }
  }

  private safeDiagnosticText(raw: string): string {
    return String(raw || "").slice(0, 1500)
      .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+/gi, "$1[REDACTED]")
      .replace(/(Basic\s+)[A-Za-z0-9+/=]+/gi, "$1[REDACTED]")
      .replace(/((?:access_token|refresh_token|id_token|api[_-]?key|client_secret|password|authorization|cookie)\s*[:=]\s*)(?:\"[^\"]*\"|'[^']*'|[^\s,;]+)/gi, "$1[REDACTED]")
      .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,})\b/g, "[SECRET REDACTED]")
      .replace(/\beyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[JWT REDACTED]");
  }

  private rememberRequest(requestId: string, change: Record<string, unknown>): void {
    const previous = this.networkRequests.find(item => item.requestId === requestId);
    if (previous) {
      Object.assign(previous, change);
    } else {
      this.networkRequests.push({ requestId, url: "", timestamp: Date.now(), ...change });
      if (this.networkRequests.length > 250) this.networkRequests.shift();
    }
  }

  private registerDiagnostics(): void {
    this.eventListeners.clear();
    this.consoleLogs = [];
    this.hasErrors = false;
    this.networkRequests = [];
    this.inflightRequests.clear();
    this.lastNetworkActivityAt = Date.now();
    this.refMetadata.clear();
    this.lastSnapshotUrl = null;
    this.lastSnapshotLines = [];
    this.activeDialog = null;
    this.on("Page.javascriptDialogOpening", (params: any) => {
      this.activeDialog = {
        type: String(params?.type || "alert"),
        message: this.safeDiagnosticText(params?.message || ""),
        ...(typeof params?.defaultPrompt === "string" && params.defaultPrompt.length > 0
          ? { defaultPrompt: this.safeDiagnosticText(params.defaultPrompt) }
          : {}),
        ...(typeof params?.url === "string" && params.url
          ? { url: this.safeUrl(params.url) }
          : {}),
        timestamp: Date.now()
      };
    });
    this.on("Page.javascriptDialogClosed", () => {
      this.activeDialog = null;
    });
    this.on("Target.detachedFromTarget", (params: any) => {
      if (params?.sessionId && params.sessionId === this.activeSessionId) {
        this.activeSessionId = null;
        this.activeTargetId = null;
      }
    });
    this.on("Target.targetDestroyed", (params: any) => {
      if (params?.targetId && params.targetId === this.activeTargetId) {
        this.activeSessionId = null;
        this.activeTargetId = null;
      }
    });
    this.on("Page.frameNavigated", (params: any) => {
      if (!params?.frame?.parentId) {
        this.inflightRequests.clear();
      }
    });
    this.on("Runtime.consoleAPICalled", (params: any) => {
      const type: BrowserConsoleLog["type"] =
        params.type === "error" ? "error" : params.type === "warning" ? "warn" : "log";
      if (type === "error") this.hasErrors = true;
      const message = (params.args || [])
        .map((a: any) => a.value === undefined ? (a.description || "") : String(a.value))
        .join(" ");
      this.consoleLogs.push({ type, text: this.safeDiagnosticText(message), timestamp: Date.now() });
      if (this.consoleLogs.length > 200) this.consoleLogs.shift();
    });
    this.on("Runtime.exceptionThrown", (params: any) => {
      this.hasErrors = true;
      const message = params.exceptionDetails?.exception?.description ||
        params.exceptionDetails?.text || "Unknown exception";
      this.consoleLogs.push({ type: "error", text: this.safeDiagnosticText(message), timestamp: Date.now() });
      if (this.consoleLogs.length > 200) this.consoleLogs.shift();
    });
    this.on("Network.requestWillBeSent", (params: any) => {
      const requestId = String(params.requestId || "");
      if (!requestId) return;
      this.inflightRequests.set(requestId, Date.now());
      this.lastNetworkActivityAt = Date.now();
      this.rememberRequest(requestId, {
        url: this.safeUrl(params.request?.url || ""),
        method: params.request?.method || "GET",
        type: params.type || "Other",
        timestamp: Date.now()
      });
    });
    this.on("Network.responseReceived", (params: any) => {
      const requestId = String(params.requestId || "");
      if (!requestId) return;
      this.lastNetworkActivityAt = Date.now();
      this.rememberRequest(requestId, {
        url: this.safeUrl(params.response?.url || ""),
        status: params.response?.status,
        mimeType: typeof params.response?.mimeType === "string" ? params.response.mimeType : undefined,
        type: params.type || "Other"
      });
    });
    this.on("Network.loadingFinished", (params: any) => {
      const requestId = String(params.requestId || "");
      if (!requestId) return;
      this.inflightRequests.delete(requestId);
      this.lastNetworkActivityAt = Date.now();
    });
    this.on("Network.loadingFailed", (params: any) => {
      const requestId = String(params.requestId || "");
      if (!requestId) return;
      this.inflightRequests.delete(requestId);
      this.lastNetworkActivityAt = Date.now();
      this.rememberRequest(requestId, {
        error: this.safeDiagnosticText(params.errorText || "Network loading failed").slice(0, 250)
      });
    });
  }

  private closeCurrentWs(reason = "CDP WebSocket closed"): void {
    const previous = this.ws;
    this.ws = null;
    for (const [id, pending] of this.pendingRequests.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`${reason} while waiting for ${pending.method}`));
      this.pendingRequests.delete(id);
    }
    if (previous) {
      try {
        previous.close();
      } catch {}
    }
  }

  private async connectTarget(target: BrowserTargetInfo, port: number): Promise<void> {
    const gen = this.closeGeneration;
    if (target.viaBrowserSession && this.browserWsUrl) {
      const endpoint = this.assertLoopbackWsUrl(this.browserWsUrl, port);
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        this.closeCurrentWs();
        await this.connectWs(endpoint.toString());
      } else if (this.activeSessionId) {
        try {
          await this.sendRaw("Target.detachFromTarget", { sessionId: this.activeSessionId }, 5000);
        } catch {}
        this.activeSessionId = null;
      }
      if (this.closeGeneration !== gen) {
        this.closeCurrentWs("Browser session closed during target attach");
        throw new Error("Browser session closed while attaching target");
      }
      const attached = await this.sendRaw("Target.attachToTarget", { targetId: target.id, flatten: true }, 10000);
      if (this.closeGeneration !== gen) {
        this.closeCurrentWs("Browser session closed during target attach");
        throw new Error("Browser session closed while attaching target");
      }
      if (!attached?.sessionId || typeof attached.sessionId !== "string") {
        throw new Error("Failed to attach CDP session to selected Chrome tab");
      }
      this.activeSessionId = attached.sessionId;
      this.activeTargetId = target.id;
      this.registerDiagnostics();
      await this.send("Page.enable");
      await this.send("Runtime.enable");
      await this.send("DOM.enable");
      await this.send("Network.enable", { maxTotalBufferSize: 1000000 });
      return;
    }

    if (!target.webSocketDebuggerUrl) throw new Error("Selected Chrome tab does not expose a CDP endpoint");
    const endpoint = this.assertLoopbackWsUrl(target.webSocketDebuggerUrl, port);
    this.browserWsUrl = null;
    this.activeSessionId = null;
    this.closeCurrentWs();
    await this.connectWs(endpoint.toString());
    if (this.closeGeneration !== gen) {
      this.closeCurrentWs("Browser session closed during target attach");
      throw new Error("Browser session closed while attaching target");
    }
    this.activeTargetId = target.id;
    this.registerDiagnostics();
    await this.send("Page.enable");
    await this.send("Runtime.enable");
    await this.send("DOM.enable");
    await this.send("Network.enable", { maxTotalBufferSize: 1000000 });
  }

  private async ensureBrowser(): Promise<void> {
    if (!this.closePromise && this.hasReadyPageSession()) {
      this.touchHeadlessActivity();
      return;
    }
    while (this.launchPromise || this.closePromise) {
      if (this.closePromise) {
        await this.closePromise.catch(() => {});
      }
      if (this.launchPromise) {
        try {
          await this.launchPromise;
        } catch {
          // Previous launch/connect failed; re-check state and retry cleanly
        }
      }
      if (!this.closePromise && this.hasReadyPageSession()) {
        this.touchHeadlessActivity();
        return;
      }
    }
    const task = this.ensureBrowserInternal();
    this.launchPromise = task;
    try {
      await task;
    } finally {
      if (this.launchPromise === task) {
        this.launchPromise = null;
      }
    }
  }

  private hasReadyPageSession(): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    if (this.activeTargetId === null) return false;
    if (this.browserWsUrl !== null && this.activeSessionId === null) return false;
    return true;
  }

  private async ensureBrowserInternal(): Promise<void> {
    if (this.hasReadyPageSession()) {
      this.touchHeadlessActivity();
      return;
    }
    if (this.attachedPort !== null) {
      this.clearIdleTimer();
      const available = await this.targets(this.attachedPort);
      const target = available.find(t => t.id === this.activeTargetId) || available[0];
      if (!target) throw new Error("Attached Chrome has no accessible page; reconnect or select a tab");
      await this.connectTarget(target, this.attachedPort);
      return;
    }
    if (this.browser && this.browser.process.exitCode === null) {
      const reattachGen = this.closeGeneration;
      try {
        const available = await this.targets(this.browser.port);
        if (this.closeGeneration !== reattachGen) {
          throw new Error("Browser session closed during reattach");
        }
        const survivor = available.find(t => t.id === this.activeTargetId) || available[0];
        if (survivor && this.browser) {
          await this.connectTarget(survivor, this.browser.port);
          if (this.closeGeneration !== reattachGen) {
            throw new Error("Browser session closed during reattach");
          }
          this.touchHeadlessActivity();
          return;
        }
      } catch (err) {
        if (this.closeGeneration !== reattachGen) {
          throw err;
        }
        // Surviving managed browser could not be reattached; fall back to close & relaunch.
      }
    }
    if (this.browser) await this.close();
    const launchGen = this.closeGeneration;
    const launched = await launchBrowser({ headless: true });
    if (this.closeGeneration !== launchGen) {
      await launched.close().catch(() => {});
      throw new Error("Browser session closed during launch");
    }
    this.browser = launched;
    this.headlessMode = true;
    try {
      const available = await this.targets(this.browser.port);
      if (this.closeGeneration !== launchGen) {
        throw new Error("Browser session closed during launch");
      }
      const target = available[0];
      if (!target) throw new Error("No Chrome page found in headless browser");
      await this.connectTarget(target, this.browser.port);
      if (this.closeGeneration !== launchGen) {
        throw new Error("Browser session closed during launch");
      }
      this.scheduleHeadlessIdleClose();
    } catch (err) {
      if (this.closeGeneration === launchGen) {
        await this.close().catch(() => {});
      }
      throw err;
    }
  }

  private closeGeneration = 0;

  private async connectWs(url: string, timeoutMs = 10000): Promise<void> {
    const gen = this.closeGeneration;
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.terminate(); } catch {}
        reject(new Error("Timeout connecting to browser WebSocket debugger"));
      }, timeoutMs);

      ws.on("open", () => {
        clearTimeout(timer);
        if (settled) {
          try { ws.terminate(); } catch {}
          return;
        }
        if (this.closeGeneration !== gen) {
          settled = true;
          try { ws.close(); } catch {
            try { ws.terminate(); } catch {}
          }
          reject(new Error("Browser session closed while connecting WebSocket"));
          return;
        }
        settled = true;
        this.ws = ws;
        resolve();
      });

      ws.on("error", (err) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        reject(err);
      });

      ws.on("message", (raw) => {
        if (this.ws !== ws) return;
        this.handleMessage(raw.toString());
      });

      ws.on("close", () => {
        if (!settled) {
          clearTimeout(timer);
          settled = true;
          reject(new Error("CDP WebSocket closed before connection opened"));
          return;
        }
        if (this.ws !== ws) return;
        for (const [, pending] of this.pendingRequests.entries()) {
          clearTimeout(pending.timer);
          pending.reject(new Error(`CDP connection closed while waiting for ${pending.method}`));
        }
        this.pendingRequests.clear();
        this.ws = null;
        this.activeSessionId = null;
        this.activeTargetId = null;
      });
    });
  }

  private handleMessage(data: string): void {
    let msg: any;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }

    if (msg.id !== undefined) {
      const pending = this.pendingRequests.get(msg.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRequests.delete(msg.id);
        if (msg.error) {
          pending.reject(new Error(`CDP Error [${pending.method}]: ${msg.error.message}`));
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    if (msg.method) {
      if (msg.method === "Target.detachedFromTarget") {
        const detachedSessionId = typeof msg.params?.sessionId === "string" ? msg.params.sessionId : null;
        const detachedTargetId = typeof msg.params?.targetId === "string" ? msg.params.targetId : null;
        const matchesSession = Boolean(detachedSessionId && detachedSessionId === this.activeSessionId);
        const matchesTarget = Boolean(detachedTargetId && detachedTargetId === this.activeTargetId);
        if (matchesSession || matchesTarget) {
          const matchedSessionId = this.activeSessionId ?? detachedSessionId;
          this.activeSessionId = null;
          this.activeTargetId = null;
          this.activeDialog = null;
          this.inflightRequests.clear();
          for (const [id, pending] of this.pendingRequests.entries()) {
            const belongsToDetachedSession = matchedSessionId
              ? pending.sessionId === matchedSessionId || (detachedSessionId !== null && pending.sessionId === detachedSessionId)
              : this.browserWsUrl === null;
            if (belongsToDetachedSession) {
              clearTimeout(pending.timer);
              this.pendingRequests.delete(id);
              pending.reject(new Error(`CDP target detached while waiting for ${pending.method}`));
            }
          }
        }
      }
      if (this.activeSessionId && msg.sessionId && msg.sessionId !== this.activeSessionId) {
        return;
      }
      const listeners = this.eventListeners.get(msg.method);
      if (listeners) {
        for (const cb of listeners) {
          try {
            cb(msg.params);
          } catch {}
        }
      }
    }
  }

  private async send(method: string, params: Record<string, unknown> = {}, timeoutMs = 30000): Promise<any> {
    return this.withActiveOperation(() => this.sendRaw(method, params, timeoutMs, this.activeSessionId ?? undefined));
  }

  private async sendRaw(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 30000,
    sessionId?: string
  ): Promise<any> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("CDP WebSocket is not connected");
    }

    const id = this.nextId++;
    const envelope: Record<string, unknown> = { id, method, params };
    if (sessionId) envelope.sessionId = sessionId;
    const payload = JSON.stringify(envelope);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`CDP command timeout: ${method} (id: ${id})`));
      }, timeoutMs);

      this.pendingRequests.set(id, { resolve, reject, timer, method, sessionId });
      this.ws!.send(payload, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pendingRequests.delete(id);
          reject(err);
        }
      });
    });
  }

  private on(method: string, callback: (params: any) => void): () => void {
    if (!this.eventListeners.has(method)) {
      this.eventListeners.set(method, new Set());
    }
    this.eventListeners.get(method)!.add(callback);
    return () => {
      this.eventListeners.get(method)?.delete(callback);
    };
  }

  public async navigate(params: BrowserNavigateParams): Promise<BrowserNavigateResult> {
    this.assertNavigableUrl(params.url);
    return this.withActiveOperation(async () => {
      await this.ensureBrowser();
      const timeoutMs = params.timeoutMs || 30000;
      const deadline = Date.now() + timeoutMs;
      const activeWs = this.ws;
      const safeTargetUrl = this.safeUrl(params.url);

      const readPageInfo = async (): Promise<BrowserNavigateResult> => {
        try {
          const remainingMs = Math.min(5_000, Math.max(500, deadline - Date.now()));
          const evalRes = await this.send(
            "Runtime.evaluate",
            {
              expression: "({ title: document.title, url: location.href })",
              returnByValue: true
            },
            remainingMs
          );
          const val = evalRes?.result?.value || {};
          return {
            ok: true,
            url: this.safeUrl(val.url || params.url),
            title: val.title || ""
          };
        } catch {
          return {
            ok: true,
            url: safeTargetUrl,
            title: ""
          };
        }
      };

      const navResult = await new Promise<BrowserNavigateResult>(async (resolve, reject) => {
        let settled = false;
        const onWsClose = () => {
          if (!settled) {
            settled = true;
            cleanup();
            reject(new Error(`CDP connection closed while navigating to ${safeTargetUrl}`));
          }
        };

        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            cleanup();
            reject(new Error(`Navigation timeout after ${timeoutMs}ms for ${safeTargetUrl}`));
          }
        }, timeoutMs);

        const removeListener = this.on("Page.loadEventFired", async () => {
          if (!settled) {
            settled = true;
            cleanup();
            resolve(await readPageInfo());
          }
        });

        const cleanup = () => {
          clearTimeout(timer);
          removeListener();
          activeWs?.off("close", onWsClose);
        };

        activeWs?.once("close", onWsClose);

        try {
          const navRes = await this.send("Page.navigate", { url: params.url }, timeoutMs);
          if (navRes?.errorText) {
            if (!settled) {
              settled = true;
              cleanup();
              reject(new Error(`Navigation failed for ${safeTargetUrl}: ${this.safeDiagnosticText(navRes.errorText)}`));
            }
            return;
          }
          // Same-document navigation (e.g. hash change) has no loaderId and does not fire Page.loadEventFired.
          if (!navRes?.loaderId && !settled) {
            settled = true;
            cleanup();
            resolve(await readPageInfo());
          }
        } catch (err) {
          if (!settled) {
            settled = true;
            cleanup();
            reject(err);
          }
        }
      });

      this.recordStep({ action: "navigate", url: params.url });
      return navResult;
    });
  }

  private buildTargetSpecWithHealing(selector?: string, target?: BrowserSemanticTarget) {
    const spec = normalizeTargetSpec(selector, target, resolveBrowserSelector);
    let fallbackSemantic: BrowserSemanticTarget | undefined;
    if (spec.isRef && spec.refId) {
      const meta = this.refMetadata.get(spec.refId);
      if (meta && (meta.name || meta.placeholder)) {
        fallbackSemantic = {
          role: meta.role || undefined,
          text: meta.name || undefined,
          placeholder: meta.placeholder || undefined
        };
      }
    }
    return { spec, fallbackSemantic };
  }

  private async dispatchTrustedMouseClick(
    x: number,
    y: number,
    button: "left" | "right" | "middle" = "left",
    clickCount = 1
  ): Promise<void> {
    const buttonsMap: Record<"left" | "right" | "middle", number> = {
      left: 1,
      right: 2,
      middle: 4
    };
    const clampedClicks = Math.min(Math.max(Math.trunc(clickCount || 1), 1), 3);
    const rx = Math.round(x);
    const ry = Math.round(y);
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: rx,
      y: ry,
      button: "none",
      buttons: 0,
      clickCount: 0
    });
    for (let c = 1; c <= clampedClicks; c++) {
      await this.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: rx,
        y: ry,
        button,
        buttons: buttonsMap[button],
        clickCount: c
      });
      const releasePromise = this.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: rx,
        y: ry,
        button,
        buttons: 0,
        clickCount: c
      });
      // Clicking a button that synchronously calls alert()/confirm()/prompt() blocks
      // CDP's mouseReleased ACK until the dialog is handled; unblock immediately when a dialog opens.
      let unsubDialog: (() => void) | undefined;
      const dialogOpened = new Promise<void>((resolve) => {
        unsubDialog = this.on("Page.javascriptDialogOpening", () => resolve());
      });
      releasePromise.catch(() => {});
      try {
        await Promise.race([releasePromise, dialogOpened]);
      } finally {
        unsubDialog?.();
      }
    }
  }

  private async resolveFrameContext(frame?: string | number): Promise<{
    executionContextId?: number;
    frameInfo?: { id: string; name?: string; url: string };
    offsetX: number;
    offsetY: number;
    offsetResolved: boolean;
  }> {
    if (frame === undefined || (typeof frame === "string" && !frame.trim())) {
      return { offsetX: 0, offsetY: 0, offsetResolved: true };
    }
    const treeRes = await this.send("Page.getFrameTree", {});
    const frames = flattenFrameTree(treeRes?.frameTree);
    if (frames.length === 0) {
      throw new Error("No frames available in the current browser page.");
    }

    let matchedIndex = -1;
    if (typeof frame === "number" && Number.isInteger(frame)) {
      if (frame >= 0 && frame < frames.length) matchedIndex = frame;
    } else if (typeof frame === "string") {
      const trimmed = frame.trim();
      if (/^\d+$/.test(trimmed)) {
        const idx = Number(trimmed);
        if (idx >= 0 && idx < frames.length) matchedIndex = idx;
      }
      if (matchedIndex === -1) {
        const lower = trimmed.toLowerCase();
        matchedIndex = frames.findIndex(
          f =>
            f.id === trimmed ||
            (f.name && f.name.toLowerCase() === lower) ||
            f.url.toLowerCase().includes(lower)
        );
      }
    }

    if (matchedIndex < 0) {
      const summary = frames
        .slice(0, 10)
        .map((f, i) => `[${i}] ${f.name ? `name="${f.name}" ` : ""}${this.safeUrl(f.url)}`)
        .join(", ");
      throw new Error(`Frame not found: ${JSON.stringify(frame)}. Available frames (${frames.length}): ${summary}`);
    }

    const matched = frames[matchedIndex];
    const frameInfo = {
      id: matched.id,
      ...(matched.name ? { name: matched.name } : {}),
      url: this.safeUrl(matched.url)
    };
    if (matchedIndex === 0) {
      return { frameInfo, offsetX: 0, offsetY: 0, offsetResolved: true };
    }

    const worldRes = await this.send("Page.createIsolatedWorld", {
      frameId: matched.id,
      worldName: "nomsod_frame"
    });
    const executionContextId = typeof worldRes?.executionContextId === "number" ? worldRes.executionContextId : undefined;
    if (!executionContextId) {
      throw new Error(`Failed to create execution context for frame ${matched.id}`);
    }

    let offsetX = 0;
    let offsetY = 0;
    let offsetResolved = true;
    const byId = new Map(frames.map(f => [f.id, f]));
    const rootId = frames[0].id;
    let curId: string | undefined = matched.id;
    const visited = new Set<string>();
    try {
      while (curId && curId !== rootId && !visited.has(curId)) {
        visited.add(curId);
        const owner = await this.send("DOM.getFrameOwner", { frameId: curId }, 5000);
        if (typeof owner?.backendNodeId !== "number") {
          offsetResolved = false;
          break;
        }
        let stepX: number | undefined;
        let stepY: number | undefined;
        const resolved = await this.send("DOM.resolveNode", { backendNodeId: owner.backendNodeId }, 5000).catch(() => null);
        const objectId = resolved?.object?.objectId;
        if (typeof objectId === "string" && objectId) {
          const rectRes = await this.send(
            "Runtime.callFunctionOn",
            {
              objectId,
              functionDeclaration:
                "function() { const r = this.getBoundingClientRect(); return { left: r.left, top: r.top }; }",
              returnByValue: true
            },
            5000
          ).catch(() => null);
          const v = rectRes?.result?.value;
          if (v && typeof v.left === "number" && typeof v.top === "number") {
            stepX = v.left;
            stepY = v.top;
          }
        }
        if (stepX === undefined || stepY === undefined) {
          const box = await this.send("DOM.getBoxModel", { backendNodeId: owner.backendNodeId }, 5000).catch(() => null);
          const content = box?.model?.content;
          if (Array.isArray(content) && content.length >= 2 && typeof content[0] === "number" && typeof content[1] === "number") {
            stepX = content[0];
            stepY = content[1];
          }
        }
        if (stepX === undefined || stepY === undefined) {
          offsetResolved = false;
          break;
        }
        offsetX += stepX;
        offsetY += stepY;
        curId = byId.get(curId)?.parentId;
      }
    } catch {
      offsetResolved = false;
    }

    return { executionContextId, frameInfo, offsetX, offsetY, offsetResolved };
  }

  public async click(params: BrowserClickParams): Promise<BrowserClickResult> {
    return this.withActiveOperation(async () => {
      await this.ensureBrowser();
      this.assertNoActiveDialog();
      const button = params.button ?? "left";
      const clickCount = params.clickCount ?? 1;

      if (typeof params.x === "number" && typeof params.y === "number" && Number.isFinite(params.x) && Number.isFinite(params.y)) {
        await this.dispatchTrustedMouseClick(params.x, params.y, button, clickCount);
        this.recordStep({ action: "clickAt", x: params.x, y: params.y, button, clickCount });
        return {
          ok: true,
          selector: `coords(${Math.round(params.x)},${Math.round(params.y)})`,
          x: Math.round(params.x),
          y: Math.round(params.y),
          trusted: true
        };
      }

      const frameCtx = await this.resolveFrameContext(params.frame);
      const { spec, fallbackSemantic } = this.buildTargetSpecWithHealing(params.selector, params.target);
      const synthetic = params.synthetic === true || (Boolean(frameCtx.executionContextId) && !frameCtx.offsetResolved);
      const expr = `
      (function() {
        ${IN_PAGE_FINDER_JS}
        const primarySpec = ${JSON.stringify({ cssSelector: spec.cssSelector, semantic: spec.semantic })};
        const fallbackSpec = ${JSON.stringify(fallbackSemantic ? { semantic: fallbackSemantic } : null)};
        let el = __nomsodFindElement(primarySpec);
        let healedRef = false;
        if (!el && fallbackSpec) {
          el = __nomsodFindElement(fallbackSpec);
          if (el) healedRef = true;
        }
        if (!el) {
          return {
            success: false,
            error: 'Element not found: ' + ${JSON.stringify(spec.rawLabel)} + (${JSON.stringify(spec.isRef)} ? ' (ref may be stale after page update; call browser_snapshot again)' : '')
          };
        }
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const rect = el.getBoundingClientRect();
        const hasBox = rect.width > 0 && rect.height > 0;
        if (${synthetic ? "true" : "false"} || !hasBox) {
          if (typeof el.click === 'function') {
            el.click();
          } else {
            el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
          }
          return { success: true, syntheticUsed: true, healedRef };
        }
        return {
          success: true,
          syntheticUsed: false,
          healedRef,
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2
        };
      })()
    `;

      const res = await this.send(
        "Runtime.evaluate",
        {
          expression: expr,
          returnByValue: true,
          ...(frameCtx.executionContextId !== undefined ? { contextId: frameCtx.executionContextId } : {})
        },
        params.timeoutMs || 30000
      );
      const val = res?.result?.value;
      if (!val || !val.success) {
        throw new Error(val?.error || `Failed to click target: ${spec.rawLabel}`);
      }

      if (!val.syntheticUsed && typeof val.x === "number" && typeof val.y === "number") {
        const clickX = val.x + frameCtx.offsetX;
        const clickY = val.y + frameCtx.offsetY;
        await this.dispatchTrustedMouseClick(clickX, clickY, button, clickCount);
        this.recordStep(
          { action: "click", selector: params.selector, target: params.target, ...(params.frame !== undefined ? { frame: params.frame } : {}), button, clickCount },
          { refMeta: spec.refId ? this.refMetadata.get(spec.refId) : undefined }
        );
        return {
          ok: true,
          selector: spec.cssSelector ?? spec.rawLabel,
          x: Math.round(clickX),
          y: Math.round(clickY),
          trusted: true,
          ...(val.healedRef ? { healedRef: true } : {})
        };
      }

      this.recordStep(
        { action: "click", selector: params.selector, target: params.target, ...(params.frame !== undefined ? { frame: params.frame } : {}), button, clickCount },
        { refMeta: spec.refId ? this.refMetadata.get(spec.refId) : undefined }
      );
      return {
        ok: true,
        selector: spec.cssSelector ?? spec.rawLabel,
        trusted: false,
        ...(val.healedRef ? { healedRef: true } : {})
      };
    });
  }

  public async type(params: BrowserTypeParams): Promise<BrowserTypeResult> {
    return this.withActiveOperation(async () => {
      await this.ensureBrowser();
      this.assertNoActiveDialog();
      const frameCtx = await this.resolveFrameContext(params.frame);
      const evalContext = frameCtx.executionContextId !== undefined ? { contextId: frameCtx.executionContextId } : {};
      const { text, clearFirst = true, pressEnter = false, inputMode = "auto" } = params;
      const { spec, fallbackSemantic } = this.buildTargetSpecWithHealing(params.selector, params.target);

      // Probe target element to decide between CDP Input.insertText (best for contenteditable / forced insertText)
      // and React-safe native prototype setter (best for controlled <input> / <textarea>).
      const probeExpr = `
      (function() {
        ${IN_PAGE_FINDER_JS}
        const primarySpec = ${JSON.stringify({ cssSelector: spec.cssSelector, semantic: spec.semantic })};
        const fallbackSpec = ${JSON.stringify(fallbackSemantic ? { semantic: fallbackSemantic } : null)};
        let el = __nomsodFindElement(primarySpec);
        if (!el && fallbackSpec) el = __nomsodFindElement(fallbackSpec);
        if (!el) {
          return {
            found: false,
            error: 'Element not found: ' + ${JSON.stringify(spec.rawLabel)} + (${JSON.stringify(spec.isRef)} ? ' (ref may be stale after page update; call browser_snapshot again)' : '')
          };
        }
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const rect = el.getBoundingClientRect();
        const isCE = Boolean(el.isContentEditable);
        const inputTypeAttr = (el.getAttribute('type') || '').toLowerCase();
        const autoCompleteAttr = (el.getAttribute('autocomplete') || '').toLowerCase();
        const isSensitive = inputTypeAttr === 'password' || /one-time-code|current-password|new-password|cc-/i.test(autoCompleteAttr);
        const fieldHints = [
          el.getAttribute('name'),
          el.id,
          el.getAttribute('aria-label'),
          typeof __nomsodAccessibleLabel === 'function' ? __nomsodAccessibleLabel(el) : '',
          el.getAttribute('title'),
          el.getAttribute('placeholder'),
          el.getAttribute('data-placeholder'),
          el.getAttribute('autocomplete')
        ].filter(v => typeof v === 'string' && v.trim().length > 0).map(v => v.trim().slice(0, 80));
        const fieldHint = fieldHints[0] || '';
        const requestedMode = ${JSON.stringify(inputMode)};
        const useInsertText = requestedMode === 'insertText' || (requestedMode === 'auto' && isCE);
        if (!useInsertText) {
          return { found: true, useInsertText: false, isSensitive, fieldHint, fieldHints };
        }
        el.focus();
        if (${clearFirst ? "true" : "false"}) {
          if (isCE) {
            const sel = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(el);
            if (sel) {
              sel.removeAllRanges();
              sel.addRange(range);
              sel.deleteFromDocument();
            } else {
              el.textContent = '';
            }
          } else if (typeof el.select === 'function') {
            el.select();
            try { document.execCommand('delete', false); } catch { el.value = ''; }
          }
        } else if (isCE) {
          const sel = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(el);
          range.collapse(false);
          if (sel) {
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
        return {
          found: true,
          useInsertText: true,
          isSensitive,
          fieldHint,
          fieldHints,
          hasBox: rect.width > 0 && rect.height > 0,
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2
        };
      })()
    `;

      const probeRes = await this.send("Runtime.evaluate", { expression: probeExpr, returnByValue: true, ...evalContext });
      const probe = probeRes?.result?.value;
      if (!probe || !probe.found) {
        throw new Error(probe?.error || `Failed to type into target: ${spec.rawLabel}`);
      }

      let finalLength = text.length;
      let resolvedMode: "insertText" | "dom" = "dom";

      if (probe.useInsertText) {
        resolvedMode = "insertText";
        if (text.length > 0) {
          await this.send("Input.insertText", { text });
        }
        const lenRes = await this.send("Runtime.evaluate", {
          expression: `(() => {
          const el = document.activeElement;
          if (!el) return ${text.length};
          return el.isContentEditable ? (el.textContent || '').length : String(el.value ?? '').length;
        })()`,
          returnByValue: true,
          ...evalContext
        });
        if (typeof lenRes?.result?.value === "number") {
          finalLength = lenRes.result.value;
        }
      } else {
        const expr = `
        (function() {
          ${IN_PAGE_FINDER_JS}
          const primarySpec = ${JSON.stringify({ cssSelector: spec.cssSelector, semantic: spec.semantic })};
          const fallbackSpec = ${JSON.stringify(fallbackSemantic ? { semantic: fallbackSemantic } : null)};
          let el = __nomsodFindElement(primarySpec);
          if (!el && fallbackSpec) el = __nomsodFindElement(fallbackSpec);
          if (!el) return { success: false, error: 'Element not found: ' + ${JSON.stringify(spec.rawLabel)} };
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          el.focus();

          const text = ${JSON.stringify(text)};
          const clearFirst = ${clearFirst ? "true" : "false"};
          const win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
          const InputCtor = win.HTMLInputElement || HTMLInputElement;
          const TextAreaCtor = win.HTMLTextAreaElement || HTMLTextAreaElement;
          const InputEventCtor = win.InputEvent || (typeof InputEvent === 'function' ? InputEvent : null);
          const EventCtor = win.Event || Event;

          const dispatchInputEvents = (inputType, data) => {
            const inputEvt = InputEventCtor
              ? new InputEventCtor('input', {
                  bubbles: true,
                  cancelable: false,
                  composed: true,
                  inputType,
                  data
                })
              : new EventCtor('input', { bubbles: true, composed: true });
            el.dispatchEvent(inputEvt);
            el.dispatchEvent(new EventCtor('change', { bubbles: true, composed: true }));
          };

          if (el instanceof InputCtor || el instanceof TextAreaCtor) {
            const prevValue = el.value;
            const nextValue = clearFirst ? text : prevValue + text;
            const proto = el instanceof TextAreaCtor ? TextAreaCtor.prototype : InputCtor.prototype;
            const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
            if (descriptor && typeof descriptor.set === 'function') {
              descriptor.set.call(el, nextValue);
            } else {
              el.value = nextValue;
            }
            const tracker = el._valueTracker;
            if (tracker && typeof tracker.setValue === 'function') {
              tracker.setValue(prevValue);
            }
            const inputType = nextValue.length === 0 ? 'deleteContentBackward' : 'insertText';
            dispatchInputEvents(inputType, nextValue.length === 0 ? null : text);
            return { success: true, length: el.value.length };
          }

          if (el.isContentEditable) {
            if (clearFirst) el.textContent = '';
            el.textContent = (el.textContent || '') + text;
            const inputType = text.length === 0 ? 'deleteContentBackward' : 'insertText';
            const inputEvt = InputEventCtor
              ? new InputEventCtor('input', {
                  bubbles: true,
                  cancelable: false,
                  composed: true,
                  inputType,
                  data: text.length === 0 ? null : text
                })
              : new EventCtor('input', { bubbles: true, composed: true });
            el.dispatchEvent(inputEvt);
            return { success: true, length: (el.textContent || '').length };
          }

          const prevValue = typeof el.value === 'string' ? el.value : '';
          const nextValue = clearFirst ? text : prevValue + text;
          el.value = nextValue;
          const tracker = el._valueTracker;
          if (tracker && typeof tracker.setValue === 'function') {
            tracker.setValue(prevValue);
          }
          const inputType = nextValue.length === 0 ? 'deleteContentBackward' : 'insertText';
          dispatchInputEvents(inputType, nextValue.length === 0 ? null : text);
          return { success: true, length: String(el.value ?? '').length };
        })()
      `;

        const res = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true, ...evalContext });
        const val = res?.result?.value;
        if (!val || !val.success) {
          throw new Error(val?.error || `Failed to type into target: ${spec.rawLabel}`);
        }
        finalLength = typeof val.length === "number" ? val.length : text.length;
      }

      if (pressEnter) {
        await this.withRecordingSuppressed(() => this.keypress({ key: "Enter" }));
      }

      this.recordStep(
        {
          action: "type",
          selector: params.selector,
          target: params.target,
          ...(params.frame !== undefined ? { frame: params.frame } : {}),
          text,
          clearFirst,
          pressEnter,
          inputMode
        },
        {
          refMeta: spec.refId ? this.refMetadata.get(spec.refId) : undefined,
          isSensitive: Boolean(probe.isSensitive),
          fieldHint: typeof probe.fieldHint === "string" ? probe.fieldHint : undefined,
          fieldHints: Array.isArray(probe.fieldHints)
            ? probe.fieldHints.filter((v: unknown): v is string => typeof v === "string" && v.trim().length > 0)
            : undefined
        }
      );

      return {
        ok: true,
        selector: spec.cssSelector ?? spec.rawLabel,
        textLength: finalLength,
        inputMode: resolvedMode,
        ...(pressEnter ? { pressedEnter: true } : {})
      };
    });
  }

  public async snapshot(params: BrowserSnapshotParams = {}): Promise<BrowserSnapshotResult> {
    return this.withActiveOperation(async () => {
    await this.ensureBrowser();
    this.assertNoActiveDialog();
    const frameCtx = await this.resolveFrameContext(params.frame);
    const maxDepth = params.maxDepth || 6;
    const textOnly = params.textOnly === true;
    const mode: BrowserSnapshotMode = params.mode ?? "compact";
    const includeConsole = params.includeConsole === true;
    const diff = params.diff === true;
    const query = typeof params.query === "string" && params.query.trim() ? params.query.trim() : "";
    const selector = typeof params.selector === "string" && params.selector.trim()
      ? resolveBrowserSelector(params.selector.trim())
      : null;
    const defaultMaxChars = textOnly ? 32_000 : mode === "full" ? 4_000 : 8_000;
    const maxChars = typeof params.maxChars === "number" && Number.isFinite(params.maxChars)
      ? Math.min(Math.max(Math.trunc(params.maxChars), 200), 100_000)
      : defaultMaxChars;

    const expr = `
      (function() {
        ${IN_PAGE_FINDER_JS}
        const selector = ${JSON.stringify(selector)};
        const textOnly = ${textOnly ? "true" : "false"};
        const mode = ${JSON.stringify(mode)};
        const maxChars = ${maxChars};
        const root = selector ? __nomsodDeepQuery(document, selector) : document.body;
        if (!root) {
          return {
            title: document.title,
            url: location.href,
            selectorMatched: false,
            htmlSnippet: '',
            lines: [],
            refs: [],
            textContent: textOnly ? '' : undefined,
            truncated: false,
            totalChars: 0
          };
        }
        if (textOnly) {
          const raw = (root.innerText || '').replace(/\\r\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
          return {
            title: document.title,
            url: location.href,
            selectorMatched: true,
            htmlSnippet: '',
            lines: [],
            refs: [],
            textContent: raw.slice(0, maxChars),
            truncated: raw.length > maxChars,
            totalChars: raw.length
          };
        }

        // Only clear refs within root so scoped snapshots preserve external @eN refs.
        let refCounter = 0;
        if (!selector) {
          document.querySelectorAll('[data-nomsod-ref]').forEach(el => el.removeAttribute('data-nomsod-ref'));
        } else {
          root.querySelectorAll('[data-nomsod-ref]').forEach(el => el.removeAttribute('data-nomsod-ref'));
          document.querySelectorAll('[data-nomsod-ref]').forEach(el => {
            const m = /^e(\\d+)$/.exec(el.getAttribute('data-nomsod-ref') || '');
            if (m) refCounter = Math.max(refCounter, Number(m[1]));
          });
        }

        const interactiveTags = new Set(['a', 'button', 'input', 'select', 'textarea']);
        const leafInteractiveTags = new Set(['a', 'button', 'input', 'select', 'textarea']);
        const genericWrapperTags = new Set(['div', 'span', 'section', 'main', 'article', 'aside', 'header', 'footer', 'nav']);
        const interactiveRoles = new Set(['button', 'textbox', 'combobox', 'menuitem', 'checkbox', 'radio', 'switch', 'tab', 'link', 'searchbox', 'option']);
        const skipTags = new Set(['script', 'style', 'noscript', 'svg', 'path', 'template', 'head', 'meta', 'link']);
        const refs = [];

        const isInteractiveEl = (node) => {
          const tag = node.tagName.toLowerCase();
          const role = (node.getAttribute('role') || '').toLowerCase();
          const tabindex = node.getAttribute('tabindex');
          if (interactiveTags.has(tag) || interactiveRoles.has(role) || node.isContentEditable) {
            return true;
          }
          if (tabindex !== null && tabindex !== '-1') {
            if (!genericWrapperTags.has(tag)) return true;
            if (__nomsodAccessibleLabel(node)) return true;
            const hasDirectText = Array.from(node.childNodes).some(
              c => c.nodeType === Node.TEXT_NODE && (c.textContent || '').trim().length > 0
            );
            return hasDirectText;
          }
          return false;
        };

        if (mode === 'full') {
          function getTree(node, depth) {
            if (depth > ${maxDepth}) return '';
            if (!node) return '';
            if (node.nodeType === Node.TEXT_NODE) {
              const t = node.textContent ? node.textContent.trim() : '';
              return t ? t : '';
            }
            if (node.nodeType === Node.ELEMENT_NODE) {
              const tag = node.tagName.toLowerCase();
              if (skipTags.has(tag)) return '';
              let attrs = '';
              const role = node.getAttribute('role') || '';
              if (isInteractiveEl(node)) {
                const refId = 'e' + (++refCounter);
                node.setAttribute('data-nomsod-ref', refId);
                attrs += ' ref="@' + refId + '"';
                const label = __nomsodAccessibleLabel(node) || (node.innerText || node.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
                refs.push({ refId, role: __nomsodImplicitRole(node) || tag, tag, name: label, placeholder: node.getAttribute('placeholder') || '' });
              }
              if (node.id) attrs += ' id="' + node.id + '"';
              if (node.className && typeof node.className === 'string') attrs += ' class="' + node.className.trim() + '"';
              if (role) attrs += ' role="' + role + '"';
              if (node.getAttribute('aria-label')) attrs += ' aria-label="' + node.getAttribute('aria-label') + '"';
              if (tag === 'a' && node.href) attrs += ' href="' + String(node.href).split(/[?#]/, 1)[0] + '"';
              if (tag === 'button') attrs += ' button';
              // Do not reveal typed input values, textarea contents, passwords, or account identifiers in snapshots.
              if (tag === 'input' && node.type) attrs += ' type="' + node.type + '"';
              if (tag === 'textarea') return '<textarea' + attrs + '></textarea>';
              const childSources = node.shadowRoot ? Array.from(node.shadowRoot.childNodes) : Array.from(node.childNodes);
              const children = childSources.map(c => getTree(c, depth + 1)).filter(Boolean).join(' ');
              return '<' + tag + attrs + '>' + (children ? ' ' + children : '') + '</' + tag + '>';
            }
            return '';
          }
          const html = getTree(root, 0);
          return {
            title: document.title,
            url: location.href,
            selectorMatched: true,
            htmlSnippet: html,
            lines: [html],
            refs,
            truncated: html.length > maxChars,
            totalChars: html.length
          };
        }

        // Compact / Interactive mode: pruned, semantic-depth aware (transparent wrappers do not consume maxDepth),
        // zero class-bloat, shadow-DOM aware, no password/input value leaks.
        const lines = [];
        const walkCompact = (node, semanticDepth, rawDepth) => {
          if (!node || semanticDepth > ${maxDepth} + 8 || rawDepth > 64 || lines.length >= 600) return;
          if (node.nodeType !== Node.ELEMENT_NODE) return;
          const tag = node.tagName.toLowerCase();
          if (skipTags.has(tag)) return;
          const style = getComputedStyle(node);
          if (style.display === 'none' || style.visibility === 'hidden') return;

          const interactive = isInteractiveEl(node);
          const role = __nomsodImplicitRole(node) || tag;
          const label = __nomsodAccessibleLabel(node);
          const placeholder = (node.getAttribute('placeholder') || node.getAttribute('data-placeholder') || '').trim();
          const directText = Array.from(node.childNodes)
            .filter(c => c.nodeType === Node.TEXT_NODE)
            .map(c => (c.textContent || '').replace(/\\s+/g, ' ').trim())
            .filter(Boolean)
            .join(' ')
            .slice(0, 140);

          let emitted = false;
          if (interactive) {
            const refId = 'e' + (++refCounter);
            node.setAttribute('data-nomsod-ref', refId);
            const ownText = (tag === 'input' || tag === 'textarea')
              ? ''
              : (node.innerText || node.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 100);
            const displayName = label || ownText;
            refs.push({ refId, role, tag, name: displayName, placeholder });
            const meta = ['@' + refId, role];
            if (tag === 'input' && node.type) meta.push('type=' + node.type);
            if (node.id) meta.push('#' + node.id);
            if (placeholder) meta.push('placeholder="' + placeholder.slice(0, 60) + '"');
            if (node.disabled) meta.push('disabled');
            if (node.getAttribute('aria-checked') === 'true' || node.checked === true) meta.push('checked');
            const suffix = displayName ? ' ' + displayName : '';
            lines.push('[' + meta.join(' ') + ']' + suffix);
            emitted = true;
            if (mode === 'interactive' && leafInteractiveTags.has(tag)) {
              // Still traverse shadowRoot if host is interactive
              if (node.shadowRoot) {
                for (const c of Array.from(node.shadowRoot.children)) walkCompact(c, semanticDepth + 1, rawDepth + 1);
              }
              return;
            }
          } else if (mode === 'compact') {
            if (/^h[1-6]$/.test(tag)) {
              const headingText = (node.innerText || node.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 140);
              if (headingText) lines.push('[' + tag + '] ' + headingText);
              return;
            }
            if (directText) {
              const prefix = node.id ? '[' + tag + ' #' + node.id + '] ' : '';
              lines.push(prefix + directText);
              emitted = true;
            }
          }

          const nextSemanticDepth = emitted ? semanticDepth + 1 : semanticDepth;
          if (node.shadowRoot) {
            for (const c of Array.from(node.shadowRoot.children)) walkCompact(c, nextSemanticDepth, rawDepth + 1);
          }
          for (const c of Array.from(node.children)) walkCompact(c, nextSemanticDepth, rawDepth + 1);
        };

        walkCompact(root, 0, 0);
        return {
          title: document.title,
          url: location.href,
          selectorMatched: true,
          htmlSnippet: '',
          lines,
          refs,
          truncated: false,
          totalChars: 0
        };
      })()
    `;

    const res = await this.send("Runtime.evaluate", {
      expression: expr,
      returnByValue: true,
      ...(frameCtx.executionContextId !== undefined ? { contextId: frameCtx.executionContextId } : {})
    });
    const val = res?.result?.value || {};
    const currentUrl = this.safeUrl(typeof val.url === "string" ? val.url : "");

    const isMainFrame = frameCtx.executionContextId === undefined;
    if (!selector && isMainFrame) {
      this.refMetadata.clear();
    }
    if (Array.isArray(val.refs)) {
      for (const r of val.refs as RefSnapshotMeta[]) {
        if (r && r.refId) this.refMetadata.set(r.refId, r);
      }
    }

    let finalSnippet = "";
    let totalChars = 0;
    let truncated = false;
    let diffStats: BrowserSnapshotResult["diffStats"];

    if (textOnly) {
      finalSnippet = "";
      totalChars = typeof val.totalChars === "number" ? val.totalChars : 0;
      truncated = Boolean(val.truncated);
    } else if (mode === "full") {
      const rawHtml = typeof val.htmlSnippet === "string" ? val.htmlSnippet : "";
      totalChars = rawHtml.length;
      truncated = rawHtml.length > maxChars;
      finalSnippet = rawHtml.slice(0, maxChars);
    } else {
      let lines: string[] = Array.isArray(val.lines) ? val.lines : [];
      const baseLinesForHistory = [...lines];

      if (query) {
        lines = filterSnapshotLinesByQuery(lines, query);
      }
      if (diff && isMainFrame && this.lastSnapshotUrl === currentUrl && this.lastSnapshotLines.length > 0) {
        const diffRes = computeSnapshotDiff(this.lastSnapshotLines, lines);
        lines = diffRes.lines;
        diffStats = diffRes.stats;
      }
      if (isMainFrame && !selector && !query) {
        this.lastSnapshotUrl = currentUrl;
        this.lastSnapshotLines = baseLinesForHistory;
      }
      const joined = lines.join("\n");
      totalChars = joined.length;
      truncated = joined.length > maxChars;
      finalSnippet = joined.slice(0, maxChars);
    }

    const result: BrowserSnapshotResult = {
      url: currentUrl,
      title: val.title || "",
      mode,
      htmlSnippet: finalSnippet,
      hasErrors: this.hasErrors,
      consoleCount: this.consoleLogs.length,
      ...(Array.isArray(val.refs) ? { refCount: val.refs.length } : {}),
      ...(includeConsole ? { consoleLogs: [...this.consoleLogs] } : {}),
      ...(diffStats ? { diffStats } : {}),
      ...(frameCtx.frameInfo ? { frame: frameCtx.frameInfo } : {})
    };
    if (textOnly) {
      result.textContent = typeof val.textContent === "string" ? val.textContent : "";
    }
    if (selector !== null) {
      result.selectorMatched = Boolean(val.selectorMatched);
    }
    result.truncated = truncated;
    result.totalChars = totalChars;
    return result;
    });
  }

  public async screenshot(params: BrowserScreenshotParams = {}): Promise<BrowserScreenshotResult> {
    return this.withActiveOperation(async () => {
      await this.ensureBrowser();
      this.assertNoActiveDialog();
      const fullPage = params.fullPage || false;

      // Avoid changing a user-owned Chrome window when capturing a full-page screenshot.
      let appliedDeviceOverride = false;
      if (fullPage && this.attachedPort === null) {
        try {
          const metrics = await this.send("Page.getLayoutMetrics");
          const contentSize = metrics?.contentSize || metrics?.cssContentSize;
          if (contentSize && contentSize.width > 0 && contentSize.height > 0) {
            await this.send("Emulation.setDeviceMetricsOverride", {
              mobile: false,
              width: Math.ceil(contentSize.width),
              height: Math.ceil(contentSize.height),
              deviceScaleFactor: 1
            });
            appliedDeviceOverride = true;
          }
        } catch {}
      }

      let res: any;
      try {
        res = await this.send("Page.captureScreenshot", {
          format: "png",
          captureBeyondViewport: fullPage
        });
      } finally {
        if (appliedDeviceOverride) {
          await this.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
        }
      }

      const base64 = res.data;
      const bytes = Math.round((base64.length * 3) / 4);

      return {
        base64,
        mimeType: "image/png",
        bytes
      };
    });
  }


  /** Attach only to a user-enabled local debugging port. Does not read cookies or passwords. */
  public async connect(params: { port: number; urlContains?: string }): Promise<{
    ok: boolean; mode: "attached"; port: number; targetId: string; url: string; title: string;
  }> {
    const port = params.port;
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error("CDP port must be an integer between 1024 and 65535");
    }
    const entryGen = this.closeGeneration;
    while (this.launchPromise || this.closePromise) {
      if (this.closePromise) {
        await this.closePromise.catch(() => {});
      }
      if (this.launchPromise) {
        await this.launchPromise.catch(() => {});
      }
    }
    if (this.closeGeneration !== entryGen) {
      throw new Error("Browser session closed during connect");
    }
    let connectResult!: {
      ok: boolean; mode: "attached"; port: number; targetId: string; url: string; title: string;
    };
    const task = (async () => {
      if (this.browser) await this.close();
      const gen = this.closeGeneration;
      try {
        const available = await this.targets(port);
        if (this.closeGeneration !== gen) {
          throw new Error("Browser session closed during connect");
        }
        const target = params.urlContains
          ? available.find(t => t.url.includes(params.urlContains!))
          : available[0];
        if (!target) {
          throw new Error(
            available.length === 0
              ? `No debuggable Chrome tabs exposed on CDP port ${port}. Ensure Chrome was launched with --remote-debugging-port=${port} or remote debugging is enabled.`
              : `No Chrome tab matched urlContains="${params.urlContains}" on CDP port ${port}.`
          );
        }
        this.clearIdleTimer();
        this.attachedPort = port;
        await this.connectTarget(target, port);
        if (this.closeGeneration !== gen) {
          throw new Error("Browser session closed during connect");
        }
        connectResult = {
          ok: true, mode: "attached", port, targetId: target.id,
          url: this.safeUrl(target.url), title: target.title
        };
      } catch (err) {
        this.closeCurrentWs("Browser connect failed");
        this.browserWsUrl = null;
        this.activeSessionId = null;
        this.activeTargetId = null;
        this.attachedPort = null;
        throw err;
      }
    })();
    this.launchPromise = task;
    try {
      await task;
      return connectResult;
    } finally {
      if (this.launchPromise === task) {
        this.launchPromise = null;
      }
    }
  }

  public async listTabs(): Promise<{
    mode: "attached" | "headless";
    tabs: Array<{ id: string; title: string; url: string; selected: boolean }>;
  }> {
    return this.withActiveOperation(async () => {
      const gen = this.closeGeneration;
      if (this.attachedPort === null && !this.browser) await this.ensureBrowser();
      if (this.closeGeneration !== gen) {
        throw new Error("Browser session closed during listTabs");
      }
      const port = this.requireActivePort("listTabs");
      const tabs = await this.targets(port);
      if (this.closeGeneration !== gen) {
        this.closeCurrentWs("Browser session closed during listTabs");
        this.activeSessionId = null;
        this.activeTargetId = null;
        throw new Error("Browser session closed during listTabs");
      }
      return {
        mode: this.attachedPort !== null ? "attached" : "headless",
        tabs: tabs.map(t => ({
          id: t.id, title: t.title, url: this.safeUrl(t.url), selected: t.id === this.activeTargetId
        }))
      };
    });
  }

  public async selectTab(targetId: string): Promise<{ ok: boolean; targetId: string; url: string }> {
    return this.withActiveOperation(async () => {
      const gen = this.closeGeneration;
      if (this.attachedPort === null && !this.browser) throw new Error("Connect to Chrome or navigate first");
      const port = this.requireActivePort("selectTab");
      const target = (await this.targets(port)).find(t => t.id === targetId);
      if (this.closeGeneration !== gen) {
        this.closeCurrentWs("Browser session closed during selectTab");
        this.activeSessionId = null;
        this.activeTargetId = null;
        throw new Error("Browser session closed during tab selection");
      }
      if (!target) throw new Error("Requested tab not found");
      await this.connectTarget(target, port);
      if (this.closeGeneration !== gen) {
        this.closeCurrentWs("Browser session closed during selectTab");
        this.activeSessionId = null;
        this.activeTargetId = null;
        throw new Error("Browser session closed during tab selection");
      }
      return { ok: true, targetId, url: this.safeUrl(target.url) };
    });
  }

  private async createTargetViaBrowserWs(wsUrl: string, url: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.terminate(); } catch {}
        reject(new Error("Timeout creating Chrome tab via CDP Target.createTarget"));
      }, 10_000);
      const finish = (err?: Error, targetId?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { ws.close(); } catch {}
        if (err) reject(err);
        else resolve(targetId!);
      };
      ws.on("open", () => {
        ws.send(JSON.stringify({ id: 1, method: "Target.createTarget", params: { url } }), (err) => {
          if (err) finish(err);
        });
      });
      ws.on("message", (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.id === 1) {
            if (msg.error) finish(new Error(`CDP Error [Target.createTarget]: ${msg.error.message}`));
            else if (typeof msg.result?.targetId === "string") finish(undefined, msg.result.targetId);
            else finish(new Error("Target.createTarget returned no targetId"));
          }
        } catch {}
      });
      ws.on("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
      ws.on("close", () => finish(new Error("Browser WebSocket closed before Target.createTarget completed")));
    });
  }

  public async newTab(params: BrowserNewTabParams = {}): Promise<BrowserNewTabResult> {
    const targetUrl = typeof params.url === "string" && params.url.trim() ? params.url.trim() : "about:blank";
    this.assertNavigableUrl(targetUrl);
    return this.withActiveOperation(async () => {
      const gen = this.closeGeneration;
      const abortIfClosed = () => {
        if (this.closeGeneration !== gen) {
          this.closeCurrentWs("Browser session closed during newTab");
          this.activeSessionId = null;
          this.activeTargetId = null;
          throw new Error("Browser session closed during newTab");
        }
      };

      if (this.attachedPort === null && !this.browser) {
        await this.ensureBrowser();
        abortIfClosed();
      }
      const port = this.requireActivePort("newTab");
      const shouldSelect = params.select !== false;
      // When selecting and navigating to a real URL, open about:blank first, attach diagnostics, then navigate cleanly.
      const createUrl = shouldSelect && targetUrl !== "about:blank" ? "about:blank" : targetUrl;

      let targetId: string | null = null;
      if (this.browserWsUrl && this.ws && this.ws.readyState === WebSocket.OPEN) {
        const created = await this.sendRaw("Target.createTarget", { url: createUrl }, 10_000);
        abortIfClosed();
        if (typeof created?.targetId === "string" && created.targetId) {
          targetId = created.targetId;
        }
      } else {
        try {
          const created = await this.send("Target.createTarget", { url: createUrl }, 10_000);
          if (typeof created?.targetId === "string" && created.targetId) {
            targetId = created.targetId;
          }
        } catch {
          // Page-level CDP session rejected Target.createTarget; fall back to browser-level WebSocket.
        }
        abortIfClosed();
        if (!targetId) {
          let bws = await this.discoverBrowserWsUrl(port);
          abortIfClosed();
          if (!bws) {
            let rawBws: string | null = null;
            try {
              const verRes = await fetch(`http://127.0.0.1:${port}/json/version`, {
                signal: AbortSignal.timeout(5000)
              });
              if (verRes.ok) {
                const ver = (await verRes.json()) as { webSocketDebuggerUrl?: string };
                if (typeof ver?.webSocketDebuggerUrl === "string") rawBws = ver.webSocketDebuggerUrl;
              }
            } catch {}
            abortIfClosed();
            if (rawBws) {
              bws = this.assertLoopbackWsUrl(rawBws, port).toString();
            }
          }
          if (!bws) {
            throw new Error(`Unable to open new tab via CDP Target.createTarget on port ${port}`);
          }
          targetId = await this.createTargetViaBrowserWs(bws, createUrl);
          abortIfClosed();
        }
      }

      if (!targetId) {
        throw new Error("Target.createTarget did not return a targetId");
      }

      if (!shouldSelect) {
        return {
          ok: true,
          targetId,
          url: this.safeUrl(targetUrl),
          title: "",
          selected: false
        };
      }

      if (this.browserWsUrl) {
        await this.connectTarget(
          { id: targetId, type: "page", title: "", url: createUrl, viaBrowserSession: true },
          port
        );
        abortIfClosed();
      } else {
        const available = await this.targets(port);
        abortIfClosed();
        const createdTarget = available.find(t => t.id === targetId);
        if (!createdTarget) {
          throw new Error(`Created tab ${targetId} was not found in Chrome targets`);
        }
        await this.connectTarget(createdTarget, port);
        abortIfClosed();
      }

      if (targetUrl !== "about:blank") {
        const nav = await this.navigate({ url: targetUrl, timeoutMs: params.timeoutMs });
        abortIfClosed();
        return {
          ok: true,
          targetId,
          url: nav.url,
          title: nav.title,
          selected: true
        };
      }

      return {
        ok: true,
        targetId,
        url: "about:blank",
        title: "",
        selected: true
      };
    });
  }

  public async hover(
    rawSelectorOrParams: string | { selector?: string; target?: BrowserSemanticTarget }
  ): Promise<{ ok: boolean; selector: string }> {
    return this.withActiveOperation(async () => {
    await this.ensureBrowser();
    this.assertNoActiveDialog();
    const params = typeof rawSelectorOrParams === "string"
      ? { selector: rawSelectorOrParams }
      : rawSelectorOrParams;
    const { spec, fallbackSemantic } = this.buildTargetSpecWithHealing(params.selector, params.target);
    const expression = `
      (function() {
        ${IN_PAGE_FINDER_JS}
        const primarySpec = ${JSON.stringify({ cssSelector: spec.cssSelector, semantic: spec.semantic })};
        const fallbackSpec = ${JSON.stringify(fallbackSemantic ? { semantic: fallbackSemantic } : null)};
        let e = __nomsodFindElement(primarySpec);
        if (!e && fallbackSpec) e = __nomsodFindElement(fallbackSpec);
        if (!e) return null;
        e.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const r = e.getBoundingClientRect();
        if (!r.width || !r.height) return null;
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()
    `;
    const result = await this.send("Runtime.evaluate", { expression, returnByValue: true });
    const point = result?.result?.value;
    if (!point) throw new Error("Hover target missing or hidden: " + spec.rawLabel);
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round(point.x), y: Math.round(point.y) });
    this.recordStep(
      { action: "hover", selector: params.selector, target: params.target },
      { refMeta: spec.refId ? this.refMetadata.get(spec.refId) : undefined }
    );
    return { ok: true, selector: spec.rawLabel };
    });
  }

  public async keypress(params: { key: string; modifiers?: Array<"Alt" | "Control" | "Meta" | "Shift"> }): Promise<{
    ok: boolean; key: string;
  }> {
    return this.withActiveOperation(async () => {
    await this.ensureBrowser();
    const keyCodes: Record<string, number> = {
      Enter: 13, Escape: 27, Tab: 9, Backspace: 8, Delete: 46,
      ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Space: 32
    };
    const key = normalizeBrowserKey(params.key);
    if (!Object.hasOwn(keyCodes, key) && !/^[a-zA-Z0-9]$/.test(key)) {
      throw new Error("Unsupported key: " + params.key);
    }
    const mask: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
    const modifiers = (params.modifiers || []).reduce((sum, item) => sum | (mask[item] || 0), 0);
    const windowsVirtualKeyCode = keyCodes[key] ?? key.toUpperCase().charCodeAt(0);
    const args = { key: key === "Space" ? " " : key, modifiers, windowsVirtualKeyCode };
    await this.send("Input.dispatchKeyEvent", { type: "keyDown", ...args });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...args });
    this.recordStep({ action: "keypress", key, modifiers: params.modifiers });
    return { ok: true, key };
    });
  }

  public async resize(params: { width: number; height: number; mobile?: boolean; deviceScaleFactor?: number }): Promise<{
    ok: boolean; width: number; height: number; mobile: boolean;
  }> {
    return this.withActiveOperation(async () => {
    await this.ensureBrowser();
    const { width, height, mobile = false, deviceScaleFactor = 1 } = params;
    if (!Number.isInteger(width) || width < 240 || width > 3840 ||
        !Number.isInteger(height) || height < 240 || height > 2160 ||
        !Number.isFinite(deviceScaleFactor) || deviceScaleFactor < 0.5 || deviceScaleFactor > 4) {
      throw new Error("Invalid viewport size or device scale factor");
    }
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, mobile, deviceScaleFactor });
    return { ok: true, width, height, mobile };
    });
  }

  public async waitFor(params: BrowserWaitParams): Promise<BrowserWaitResult> {
    return this.withActiveOperation(async () => {
      await this.ensureBrowser();
      const timeout = Math.min(Math.max(params.timeoutMs || 10000, 200), 30000);
      const started = Date.now();

      const hasSelectorOrTarget = Boolean(
        (params.selector && params.selector.trim()) ||
        (params.target && (params.target.selector || params.target.text || params.target.role || params.target.label || params.target.placeholder))
      );
      const hasText = typeof params.text === "string" && params.text.length > 0;
      const hasTextGone = typeof params.textGone === "string" && params.textGone.length > 0;
      const hasUrlContains = typeof params.urlContains === "string" && params.urlContains.length > 0;
      const hasNetworkIdle = typeof params.networkIdleMs === "number" && params.networkIdleMs > 0;

      if (!hasSelectorOrTarget && !hasText && !hasTextGone && !hasUrlContains && !hasNetworkIdle) {
        throw new Error("waitFor requires at least one condition: selector, target, text, textGone, urlContains, or networkIdleMs");
      }

      const spec = hasSelectorOrTarget
        ? normalizeTargetSpec(params.selector, params.target, resolveBrowserSelector)
        : null;

      const conditionParts: string[] = [];
      if (spec) conditionParts.push(params.hidden ? `hidden(${spec.rawLabel})` : `element(${spec.rawLabel})`);
      if (hasText) conditionParts.push(`text(${params.text})`);
      if (hasTextGone) conditionParts.push(`textGone(${params.textGone})`);
      if (hasUrlContains) conditionParts.push(`urlContains(${params.urlContains})`);
      if (hasNetworkIdle) conditionParts.push(`networkIdle(${params.networkIdleMs}ms)`);
      const conditionLabel = conditionParts.join(" && ");

      const expression = `
      (function() {
        ${IN_PAGE_FINDER_JS}
        const spec = ${JSON.stringify(spec ? { cssSelector: spec.cssSelector, semantic: spec.semantic } : null)};
        const requireVisible = ${Boolean(params.visible) ? "true" : "false"};
        const requireHidden = ${Boolean(params.hidden) ? "true" : "false"};
        const wantText = ${JSON.stringify(hasText ? params.text : null)};
        const goneText = ${JSON.stringify(hasTextGone ? params.textGone : null)};
        const urlNeedle = ${JSON.stringify(hasUrlContains ? params.urlContains : null)};

        if (urlNeedle && !location.href.includes(urlNeedle)) return false;

        if (spec) {
          const el = __nomsodFindElement(spec);
          if (requireHidden) {
            if (el && __nomsodIsVisible(el)) return false;
          } else {
            if (!el) return false;
            if (requireVisible && !__nomsodIsVisible(el)) return false;
          }
        }

        if (wantText || goneText) {
          const bodyText = (document.body && (document.body.innerText || document.body.textContent)) || '';
          if (wantText && !bodyText.includes(wantText)) return false;
          if (goneText && bodyText.includes(goneText)) return false;
        }

        return true;
      })()
    `;

      const needsDomCheck = hasSelectorOrTarget || hasText || hasTextGone || hasUrlContains;
      while (Date.now() - started < timeout) {
        let domOk = true;
        if (needsDomCheck) {
          const result = await this.send("Runtime.evaluate", { expression, returnByValue: true }, 5000);
          domOk = result?.result?.value === true;
        }
        if (hasNetworkIdle) {
          this.pruneStaleInflightRequests();
        }
        const networkOk = !hasNetworkIdle || (
          this.inflightRequests.size === 0 &&
          Date.now() - this.lastNetworkActivityAt >= (params.networkIdleMs ?? 500)
        );
        if (domOk && networkOk) {
          this.recordStep(
            {
              action: "wait",
              selector: params.selector,
              target: params.target,
              text: params.text,
              textGone: params.textGone,
              urlContains: params.urlContains,
              visible: params.visible,
              hidden: params.hidden,
              networkIdleMs: params.networkIdleMs
            },
            { refMeta: spec?.refId ? this.refMetadata.get(spec.refId) : undefined }
          );
          return {
            ok: true,
            ...(spec ? { selector: spec.rawLabel } : {}),
            condition: conditionLabel,
            elapsedMs: Date.now() - started
          };
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error("Timed out waiting for: " + conditionLabel);
    });
  }

  public async scroll(params: BrowserScrollParams = {}): Promise<BrowserScrollResult> {
    return this.withActiveOperation(async () => {
    await this.ensureBrowser();
    this.assertNoActiveDialog();
    const amount = typeof params.amount === "number" && Number.isFinite(params.amount)
      ? Math.min(Math.max(Math.trunc(params.amount), 10), 10_000)
      : 500;
    let deltaX = typeof params.deltaX === "number" && Number.isFinite(params.deltaX) ? params.deltaX : 0;
    let deltaY = typeof params.deltaY === "number" && Number.isFinite(params.deltaY) ? params.deltaY : 0;
    if (deltaX === 0 && deltaY === 0) {
      const dir = params.direction ?? "down";
      if (dir === "down") deltaY = amount;
      else if (dir === "up") deltaY = -amount;
      else if (dir === "right") deltaX = amount;
      else if (dir === "left") deltaX = -amount;
    }

    const hasTarget = Boolean(
      (params.selector && params.selector.trim()) ||
      (params.target && (params.target.selector || params.target.text || params.target.role || params.target.label || params.target.placeholder))
    );
    if (hasTarget) {
      const { spec } = this.buildTargetSpecWithHealing(params.selector, params.target);
      const expr = `
        (function() {
          ${IN_PAGE_FINDER_JS}
          const el = __nomsodFindElement(${JSON.stringify({ cssSelector: spec.cssSelector, semantic: spec.semantic })});
          if (!el) return { ok: false, error: 'Scroll target not found: ' + ${JSON.stringify(spec.rawLabel)} };
          el.scrollBy({ left: ${deltaX}, top: ${deltaY}, behavior: 'instant' });
          return { ok: true };
        })()
      `;
      const res = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true });
      if (!res?.result?.value?.ok) {
        throw new Error(res?.result?.value?.error || `Failed to scroll target: ${spec.rawLabel}`);
      }
      this.recordStep(
        { action: "scroll", selector: params.selector, target: params.target, direction: params.direction, amount, deltaX, deltaY },
        { refMeta: spec.refId ? this.refMetadata.get(spec.refId) : undefined }
      );
      return { ok: true, deltaX, deltaY };
    }

    await this.send("Runtime.evaluate", {
      expression: `window.scrollBy({ left: ${deltaX}, top: ${deltaY}, behavior: 'instant' })`,
      returnByValue: true
    });
    this.recordStep({ action: "scroll", direction: params.direction ?? "down", amount, deltaX, deltaY });
    return { ok: true, deltaX, deltaY };
    });
  }

  public async selectOption(params: BrowserSelectParams): Promise<BrowserSelectResult> {
    return this.withActiveOperation(async () => {
    await this.ensureBrowser();
    this.assertNoActiveDialog();
    const { spec, fallbackSemantic } = this.buildTargetSpecWithHealing(params.selector, params.target);
    const expr = `
      (function() {
        ${IN_PAGE_FINDER_JS}
        const primarySpec = ${JSON.stringify({ cssSelector: spec.cssSelector, semantic: spec.semantic })};
        const fallbackSpec = ${JSON.stringify(fallbackSemantic ? { semantic: fallbackSemantic } : null)};
        let el = __nomsodFindElement(primarySpec);
        if (!el && fallbackSpec) el = __nomsodFindElement(fallbackSpec);
        if (!el || el.tagName.toLowerCase() !== 'select') {
          return { ok: false, error: 'Select element not found: ' + ${JSON.stringify(spec.rawLabel)} };
        }
        const wantVal = ${JSON.stringify(params.value ?? null)};
        const wantLabel = ${JSON.stringify(params.label ?? null)};
        const options = Array.from(el.options || []);
        const match = options.find(opt =>
          (wantVal !== null && opt.value === wantVal) ||
          (wantLabel !== null && (opt.textContent || '').trim() === wantLabel)
        );
        if (!match) {
          return { ok: false, error: 'Option not found in select: ' + ${JSON.stringify(params.value ?? params.label ?? "")} };
        }
        const prevValue = el.value;
        const win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
        const SelectCtor = win.HTMLSelectElement || HTMLSelectElement;
        const descriptor = Object.getOwnPropertyDescriptor(SelectCtor.prototype, 'value');
        if (descriptor && typeof descriptor.set === 'function') {
          descriptor.set.call(el, match.value);
        } else {
          el.value = match.value;
        }
        const tracker = el._valueTracker;
        if (tracker && typeof tracker.setValue === 'function') {
          tracker.setValue(prevValue);
        }
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        return { ok: true, value: match.value, label: (match.textContent || '').trim() };
      })()
    `;
    const res = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true });
    const val = res?.result?.value;
    if (!val || !val.ok) {
      throw new Error(val?.error || `Failed to select option in ${spec.rawLabel}`);
    }
    this.recordStep(
      { action: "select", selector: params.selector, target: params.target, value: val.value, label: val.label },
      { refMeta: spec.refId ? this.refMetadata.get(spec.refId) : undefined }
    );
    return { ok: true, selector: spec.rawLabel, value: val.value, label: val.label };
    });
  }

  public async consoleMessages(params: { errorsOnly?: boolean; limit?: number } = {}): Promise<{
    count: number; messages: BrowserConsoleLog[];
  }> {
    await this.ensureBrowser();
    const messages = params.errorsOnly ? this.consoleLogs.filter(x => x.type === "error") : this.consoleLogs;
    const limit = Math.min(Math.max(params.limit || 50, 1), 200);
    return { count: messages.length, messages: messages.slice(-limit) };
  }

  public async networkMessages(params: {
    failuresOnly?: boolean;
    limit?: number;
    includeBodies?: boolean;
    maxBodyBytes?: number;
  } = {}): Promise<{
    count: number; requests: BrowserNetworkRecord[];
  }> {
    await this.ensureBrowser();
    const requests = params.failuresOnly
      ? this.networkRequests.filter(x => (x.status ?? 0) >= 400 || Boolean(x.error))
      : this.networkRequests;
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
          const bodyRes = await this.send("Network.getResponseBody", { requestId: rec.requestId }, 3000);
          if (bodyRes && !bodyRes.base64Encoded && typeof bodyRes.body === "string") {
            const preCap = Math.max(maxBodyBytes * 4, 65_536);
            const wasPreCapped = bodyRes.body.length > preCap;
            const safe = this.safeDiagnosticText(wasPreCapped ? bodyRes.body.slice(0, preCap) : bodyRes.body);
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

  /** Lightweight, read-only accessibility, responsive and navigation performance check. */
  public async audit(): Promise<{
    url: string;
    viewport: { width: number; height: number; documentWidth: number };
    horizontalOverflow: boolean;
    missingImageAlt: number;
    unlabeledInputs: number;
    unlabeledButtons: number;
    navigationTiming: Record<string, number> | null;
  }> {
    await this.ensureBrowser();
    const expression = [
      "(() => {",
      "const inputs=[...document.querySelectorAll('input:not([type=hidden]),select,textarea')];",
      "const buttons=[...document.querySelectorAll('button,[role=button]')];",
      "const images=[...document.querySelectorAll('img')];",
      "const hasName = e => Boolean((e.getAttribute('aria-label')||'').trim() ||",
      "(e.getAttribute('aria-labelledby')||'').trim() ||",
      "(e.getAttribute('title')||'').trim() ||",
      "(e.innerText||e.textContent||'').trim());",
      "const nav=performance.getEntriesByType('navigation')[0];",
      "return { url: location.origin+location.pathname,",
      "viewport: {width:innerWidth,height:innerHeight,documentWidth:document.documentElement.scrollWidth},",
      "horizontalOverflow:document.documentElement.scrollWidth>innerWidth+1,",
      "missingImageAlt:images.filter(e=>!e.hasAttribute('alt')).length,",
      "unlabeledInputs:inputs.filter(e=>!(e.labels&&e.labels.length)&&!hasName(e)).length,",
      "unlabeledButtons:buttons.filter(e=>!hasName(e)).length,",
      "navigationTiming:nav ? {",
      "dnsMs:Math.round(nav.domainLookupEnd-nav.domainLookupStart),",
      "connectMs:Math.round(nav.connectEnd-nav.connectStart),",
      "responseMs:Math.round(nav.responseEnd-nav.responseStart),",
      "domContentLoadedMs:Math.round(nav.domContentLoadedEventEnd),",
      "loadMs:Math.round(nav.loadEventEnd)",
      "} : null }; })()"
    ].join("");
    const result = await this.send("Runtime.evaluate", { expression, returnByValue: true });
    if (result?.exceptionDetails) throw new Error("Browser audit failed");
    return result.result.value;
  }

  public async dialog(params: BrowserDialogParams): Promise<BrowserDialogResult> {
    await this.ensureBrowser();
    const action = params.action;
    if (action === "inspect") {
      return {
        ok: true,
        action,
        present: this.activeDialog !== null,
        dialog: this.activeDialog
      };
    }
    if (!this.activeDialog) {
      return {
        ok: false,
        action,
        present: false,
        dialog: null
      };
    }
    const current = this.activeDialog;
    await this.send("Page.handleJavaScriptDialog", {
      accept: action === "accept",
      ...(action === "accept" && typeof params.promptText === "string"
        ? { promptText: params.promptText }
        : {})
    });
    this.activeDialog = null;
    return {
      ok: true,
      action,
      present: true,
      dialog: current
    };
  }

  public async uploadFiles(params: BrowserUploadFilesParams): Promise<BrowserUploadFilesResult> {
    return this.withActiveOperation(async () => {
      const files = Array.isArray(params.files) ? params.files : [];
      if (files.length === 0 || files.length > 20) {
        throw new Error("files must contain between 1 and 20 file paths");
      }
      const normalizeForSymlinkCheck = (p: string): string => {
        const normalized = path.normalize(p);
        if (process.platform === "darwin" && (normalized.startsWith("/private/var/") || normalized.startsWith("/private/tmp/"))) {
          return normalized.slice("/private".length);
        }
        return process.platform === "win32" ? normalized.toLowerCase() : normalized;
      };
      for (const filePath of files) {
        if (typeof filePath !== "string" || !path.isAbsolute(filePath)) {
          throw new Error("Each upload path must be an absolute local file path");
        }
        const stat = await fs.lstat(filePath);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          throw new Error("Upload paths must be regular files (symlinks and directories are rejected)");
        }
        const resolvedPath = path.resolve(filePath);
        const realPath = await fs.realpath(resolvedPath);
        if (normalizeForSymlinkCheck(realPath) !== normalizeForSymlinkCheck(resolvedPath)) {
          throw new Error("Upload paths must not traverse symlinks");
        }
      }

      await this.ensureBrowser();

      // Atomic file-chooser interception mode for SPA proxy upload buttons (always disarmed in finally)
      if (params.triggerSelector || params.triggerTarget) {
        const timeoutMs = Math.min(Math.max(params.timeoutMs || 10_000, 500), 30_000);
        const triggerSpec = normalizeTargetSpec(params.triggerSelector, params.triggerTarget, resolveBrowserSelector);
        await this.send("Page.setInterceptFileChooserDialog", { enabled: true });
        const activeWs = this.ws;
        let unsub: (() => void) = () => {};
        let timer: NodeJS.Timeout | undefined;
        let onWsClose: (() => void) | undefined;
        let settled = false;
        try {
          const chooserPromise = new Promise<{ backendNodeId?: number }>((resolve, reject) => {
            timer = setTimeout(() => {
              if (settled) return;
              settled = true;
              reject(new Error(`Timed out waiting for file chooser dialog after clicking ${triggerSpec.rawLabel}`));
            }, timeoutMs);
            onWsClose = () => {
              if (settled) return;
              settled = true;
              if (timer) clearTimeout(timer);
              reject(new Error(`CDP connection closed while waiting for file chooser dialog after clicking ${triggerSpec.rawLabel}`));
            };
            activeWs?.once("close", onWsClose);
            unsub = this.on("Page.fileChooserOpened", (evt: any) => {
              if (settled) return;
              settled = true;
              if (timer) clearTimeout(timer);
              resolve({ backendNodeId: evt?.backendNodeId });
            });
          });
          // Prevent unhandledRejection if click() throws or outlasts chooserPromise's timeout/close.
          chooserPromise.catch(() => {});

          await this.withRecordingSuppressed(() =>
            this.click({
              selector: params.triggerSelector,
              target: params.triggerTarget,
              timeoutMs
            })
          );

          const chooser = await chooserPromise;
          if (typeof chooser.backendNodeId !== "number") {
            throw new Error("File chooser opened without a backendNodeId");
          }
          await this.send("DOM.setFileInputFiles", {
            backendNodeId: chooser.backendNodeId,
            files
          });
          this.recordStep(
            { action: "upload", triggerSelector: params.triggerSelector, triggerTarget: params.triggerTarget, files },
            { refMeta: triggerSpec.refId ? this.refMetadata.get(triggerSpec.refId) : undefined }
          );
          return {
            ok: true,
            selector: triggerSpec.rawLabel,
            fileCount: files.length,
            viaFileChooser: true
          };
        } finally {
          settled = true;
          if (timer) clearTimeout(timer);
          unsub();
          if (onWsClose) activeWs?.off("close", onWsClose);
          await this.send("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => {});
        }
      }

      const { spec } = this.buildTargetSpecWithHealing(params.selector, params.target);
      let nodeId: number | undefined;
      let documentRequested = false;
      if (spec.cssSelector) {
        const doc = await this.send("DOM.getDocument", { depth: 0 });
        documentRequested = true;
        const rootNodeId = doc?.root?.nodeId;
        if (typeof rootNodeId !== "number") {
          throw new Error("Failed to read browser DOM document");
        }
        try {
          const queried = await this.send("DOM.querySelector", { nodeId: rootNodeId, selector: spec.cssSelector });
          if (typeof queried?.nodeId === "number" && queried.nodeId !== 0) {
            nodeId = queried.nodeId;
          }
        } catch {}
      }

      // Fallback via Runtime.evaluate + DOM.requestNode (supports Shadow DOM and semantic targets)
      if (!nodeId) {
        if (!documentRequested) {
          await this.send("DOM.getDocument", { depth: 0 });
          documentRequested = true;
        }
        const evalRes = await this.send("Runtime.evaluate", {
          expression: `(() => {
          ${IN_PAGE_FINDER_JS}
          return __nomsodFindElement(${JSON.stringify({ cssSelector: spec.cssSelector, semantic: spec.semantic })});
        })()`,
          returnByValue: false
        });
        const objectId = evalRes?.result?.objectId;
        if (typeof objectId === "string" && objectId) {
          try {
            const req = await this.send("DOM.requestNode", { objectId });
            if (typeof req?.nodeId === "number" && req.nodeId !== 0) {
              nodeId = req.nodeId;
            }
          } finally {
            await this.send("Runtime.releaseObject", { objectId }).catch(() => {});
          }
        }
      }

      if (!nodeId) {
        throw new Error(
          `File input not found for selector: ${spec.rawLabel}${spec.isRef ? " (ref may be stale after page update; call browser_snapshot again)" : ""}`
        );
      }
      await this.send("DOM.setFileInputFiles", { nodeId, files });
      this.recordStep(
        { action: "upload", selector: params.selector, target: params.target, files },
        { refMeta: spec.refId ? this.refMetadata.get(spec.refId) : undefined }
      );
      return {
        ok: true,
        selector: spec.cssSelector ?? spec.rawLabel,
        fileCount: files.length
      };
    });
  }

  public async runSteps(params: BrowserRunStepsParams): Promise<BrowserRunStepsResult> {
    return this.withActiveOperation(async () => {
      if (!Array.isArray(params.steps) || params.steps.length === 0 || params.steps.length > 32) {
        throw new Error("steps must contain between 1 and 32 browser steps");
      }
      await this.ensureBrowser();
      const started = Date.now();
      const stopOnError = params.stopOnError !== false;
      const outcomes: BrowserStepOutcome[] = [];
      let allOk = true;

      for (let i = 0; i < params.steps.length; i++) {
        const step = params.steps[i];
        const stepStart = Date.now();
        try {
          let result: unknown;
          switch (step.action) {
            case "navigate":
              result = await this.navigate({ url: step.url, timeoutMs: step.timeoutMs });
              break;
            case "click":
              result = await this.click(step);
              break;
            case "clickAt":
              result = await this.click({
                x: step.x,
                y: step.y,
                button: step.button,
                clickCount: step.clickCount
              });
              break;
            case "type":
              result = await this.type(step);
              break;
            case "keypress":
              result = await this.keypress({ key: step.key, modifiers: step.modifiers });
              break;
            case "hover":
              result = await this.hover({ selector: step.selector, target: step.target });
              break;
            case "scroll":
              result = await this.scroll(step);
              break;
            case "select":
              result = await this.selectOption(step);
              break;
            case "wait":
              if (typeof step.sleepMs === "number" && step.sleepMs > 0) {
                const clamped = Math.min(Math.max(Math.trunc(step.sleepMs), 10), 15_000);
                await new Promise(resolve => setTimeout(resolve, clamped));
                result = { ok: true, condition: `sleep(${clamped}ms)`, elapsedMs: clamped };
              } else {
                result = await this.waitFor(step);
              }
              break;
            case "upload":
              result = await this.uploadFiles(step);
              break;
            default:
              throw new Error(`Unsupported browser step action: ${String((step as any)?.action)}`);
          }
          outcomes.push({
            index: i,
            action: step.action,
            ok: true,
            elapsedMs: Date.now() - stepStart,
            result
          });
        } catch (err: any) {
          allOk = false;
          outcomes.push({
            index: i,
            action: step.action,
            ok: false,
            elapsedMs: Date.now() - stepStart,
            error: String(err?.message || err || "Step failed")
          });
          if (stopOnError) break;
        }
      }

      let snapshot: BrowserSnapshotResult | undefined;
      const observe = params.observe ?? "none";
      if (observe !== "none") {
        try {
          snapshot = await this.snapshot({
            mode: observe === "interactive" ? "interactive" : "compact",
            diff: observe === "diff",
            maxChars: params.observeMaxChars
          });
        } catch {
          // Best-effort observation after steps; do not hide step outcomes
        }
      }

      return {
        ok: allOk,
        totalSteps: params.steps.length,
        completedSteps: outcomes.filter(o => o.ok).length,
        elapsedMs: Date.now() - started,
        steps: outcomes,
        ...(snapshot ? { snapshot } : {})
      };
    });
  }

  private async readCurrentUrlAndTitle(): Promise<{ rawUrl: string; safeUrl: string; title: string }> {
    try {
      const res = await this.send("Runtime.evaluate", {
        expression: "({ url: location.href, title: document.title })",
        returnByValue: true
      }, 5000);
      const val = res?.result?.value || {};
      const rawUrl = typeof val.url === "string" ? val.url : "about:blank";
      return { rawUrl, safeUrl: this.safeUrl(rawUrl), title: typeof val.title === "string" ? val.title : "" };
    } catch {
      return { rawUrl: "about:blank", safeUrl: "about:blank", title: "" };
    }
  }

  private resolveNavigableCarryoverUrl(rawUrl?: string | null): string {
    const candidate = typeof rawUrl === "string" ? rawUrl.trim() : "";
    if (!candidate || candidate.toLowerCase() === "about:blank") {
      return "about:blank";
    }
    try {
      this.assertNavigableUrl(candidate);
      return candidate;
    } catch {
      return "about:blank";
    }
  }

  private async launchAndConnectManagedBrowser(options: {
    headless: boolean;
    profileName?: string | null;
    browser?: "chrome" | "edge" | "chromium" | "any";
    url?: string;
    cookiesToRestore?: Array<Record<string, unknown>>;
  }): Promise<{ url: string; title: string }> {
    assertProfileEnvironmentAllowed({ headed: !options.headless });
    if (options.url && options.url !== "about:blank") {
      this.assertNavigableUrl(options.url);
    }

    const entryGen = this.closeGeneration;
    while (this.launchPromise || this.closePromise) {
      if (this.closePromise) {
        await this.closePromise.catch(() => {});
      }
      if (this.launchPromise) {
        await this.launchPromise.catch(() => {});
      }
    }
    if (this.closeGeneration !== entryGen) {
      throw new Error("Browser session closed during launch");
    }

    let result!: { url: string; title: string };
    const task = (async () => {
      if (this.browser || this.attachedPort !== null) {
        await this.close();
      }
      const gen = this.closeGeneration;
      let lock: ProfileLockHandle | null = null;
      let launched: LaunchedBrowser | null = null;
      let handedOff = false;

      const assertStillCurrent = () => {
        if (this.closeGeneration !== gen) {
          throw new Error("Browser session closed during launch");
        }
      };

      try {
        if (options.profileName) {
          const resolved = resolveProfileDir(options.profileName);
          lock = await acquireProfileLock(resolved.name, { headless: options.headless });
          assertStillCurrent();
        }

        launched = await launchBrowser({
          headless: options.headless,
          browser: options.browser,
          userDataDir: lock?.profileDir
        });
        assertStillCurrent();

        this.browser = launched;
        this.headlessMode = options.headless;
        this.activeProfileName = lock?.profileName ?? null;
        this.activeProfileLock = lock;
        handedOff = true;
        if (lock) {
          await lock.update({ browserPid: launched.pid, port: launched.port, headless: options.headless });
          assertStillCurrent();
        }

        const available = await this.targets(launched.port);
        assertStillCurrent();
        const target = available[0];
        if (!target) {
          throw new Error("No Chrome page found in launched browser");
        }
        await this.connectTarget(target, launched.port);
        assertStillCurrent();

        if (Array.isArray(options.cookiesToRestore) && options.cookiesToRestore.length > 0) {
          const sanitizedCookies = options.cookiesToRestore
            .filter(c => c && typeof c.name === "string" && typeof c.value === "string")
            .map(c => ({
              name: c.name,
              value: c.value,
              domain: c.domain,
              path: c.path,
              secure: c.secure,
              httpOnly: c.httpOnly,
              sameSite: c.sameSite,
              expires: c.expires
            }));
          if (sanitizedCookies.length > 0) {
            await this.send("Network.setCookies", { cookies: sanitizedCookies }).catch(() => {});
            assertStillCurrent();
          }
        }

        if (options.url && options.url !== "about:blank") {
          if (!this.hasReadyPageSession()) {
            throw new Error("Browser session closed during launch");
          }
          const nav = await this.navigate({ url: options.url });
          assertStillCurrent();
          if (!options.headless) {
            await this.send("Page.bringToFront").catch(() => {});
            assertStillCurrent();
          }
          this.scheduleHeadlessIdleClose();
          result = { url: nav.url, title: nav.title };
          return;
        }

        if (!options.headless) {
          await this.send("Page.bringToFront").catch(() => {});
          assertStillCurrent();
        }
        this.scheduleHeadlessIdleClose();
        const info = await this.readCurrentUrlAndTitle();
        assertStillCurrent();
        result = { url: info.safeUrl, title: info.title };
      } catch (err) {
        if (!handedOff) {
          if (launched && this.browser !== launched) {
            await launched.close().catch(() => {});
          }
          if (lock && this.activeProfileLock !== lock) {
            await lock.release().catch(() => {});
          }
        }
        if (this.closeGeneration === gen) {
          await this.close().catch(() => {});
        }
        throw err;
      }
    })();

    this.launchPromise = task;
    try {
      await task;
      return result;
    } finally {
      if (this.launchPromise === task) {
        this.launchPromise = null;
      }
    }
  }

  public async profile(params: BrowserProfileParams): Promise<Record<string, unknown>> {
    return this.withActiveOperation(async () => {
      switch (params.action) {
        case "list": {
          const profiles = await listBrowserProfiles(this.activeProfileName);
          return {
            ok: true,
            action: "list",
            activeProfile: this.activeProfileName,
            profiles
          };
        }
        case "status": {
          return {
            ok: true,
            action: "status",
            activeProfile: this.activeProfileName,
            mode: this.attachedPort !== null ? "attached" : this.browser ? (this.headlessMode ? "headless" : "headed") : "closed",
            headless: this.headlessMode,
            takeoverActive: Boolean(this.takeoverState?.active),
            recording: this.recorder.isActive()
          };
        }
        case "delete": {
          if (!params.profile || !params.profile.trim()) {
            throw new Error("profile name is required for action='delete'");
          }
          const res = await deleteBrowserProfile(params.profile, this.activeProfileName);
          return { ...res, action: "delete" };
        }
        case "open": {
          if (!params.profile || !params.profile.trim()) {
            throw new Error("profile name is required for action='open'");
          }
          const headless = params.headless !== false;
          const resolved = resolveProfileDir(params.profile);
          assertProfileEnvironmentAllowed({ headed: !headless });
          if (params.url && params.url !== "about:blank") {
            this.assertNavigableUrl(params.url);
          }
          await this.close();
          const opened = await this.launchAndConnectManagedBrowser({
            headless,
            profileName: resolved.name,
            browser: params.browser,
            url: params.url
          });
          return {
            ok: true,
            action: "open",
            profile: resolved.name,
            headless,
            url: opened.url,
            title: opened.title
          };
        }
        default:
          throw new Error(`Unsupported browser_profile action: ${String((params as any)?.action)}`);
      }
    });
  }

  public async takeover(params: BrowserTakeoverParams): Promise<BrowserTakeoverResult> {
    return this.withActiveOperation(async () => {
      switch (params.action) {
        case "start": {
          assertProfileEnvironmentAllowed({ headed: true });
          if (params.url && params.url !== "about:blank") {
            this.assertNavigableUrl(params.url);
          }

          let cookiesToCarry: Array<Record<string, unknown>> = [];
          let currentRawUrl = params.url || "about:blank";
          const previousHeadless = this.headlessMode;
          const previousProfile = this.activeProfileName;

          if (this.hasReadyPageSession()) {
            const info = await this.readCurrentUrlAndTitle();
            if (!params.url && info.rawUrl && info.rawUrl !== "about:blank") {
              currentRawUrl = this.resolveNavigableCarryoverUrl(info.rawUrl);
            }
            if (this.attachedPort === null && this.headlessMode) {
              try {
                const ck = await this.send("Network.getAllCookies", {}, 5000);
                if (Array.isArray(ck?.cookies)) {
                  cookiesToCarry = ck.cookies;
                }
              } catch {}
            }
          }

          let finalUrl = this.safeUrl(currentRawUrl);
          let finalTitle = "";

          if (this.attachedPort !== null || (this.browser && !this.headlessMode)) {
            if (params.url && params.url !== "about:blank") {
              const nav = await this.navigate({ url: params.url });
              finalUrl = nav.url;
              finalTitle = nav.title;
            } else {
              const info = await this.readCurrentUrlAndTitle();
              finalUrl = info.safeUrl;
              finalTitle = info.title;
            }
            await this.send("Page.bringToFront").catch(() => {});
          } else {
            await this.close();
            const opened = await this.launchAndConnectManagedBrowser({
              headless: false,
              profileName: previousProfile,
              url: currentRawUrl,
              cookiesToRestore: cookiesToCarry
            });
            finalUrl = opened.url;
            finalTitle = opened.title;
          }

          this.takeoverState = {
            active: true,
            startedAt: new Date().toISOString(),
            reason: params.reason,
            previousHeadless,
            previousProfile,
            startUrl: finalUrl
          };

          return {
            ok: true,
            status: "takeover_active",
            profile: this.activeProfileName,
            headless: false,
            url: finalUrl,
            message: params.reason
              ? `Headed browser is open for manual user action (${params.reason}). Call browser_takeover(action='wait') or browser_takeover(action='finish') when ready.`
              : "Headed browser is open for manual user action. Call browser_takeover(action='wait') or browser_takeover(action='finish') when ready."
          };
        }

        case "wait": {
          if (!this.browser && this.attachedPort === null) {
            throw new Error("No active browser session for takeover wait. Call browser_takeover(action='start') first.");
          }
          const gen = this.closeGeneration;
          const isManaged = this.attachedPort === null;
          const assertTakeoverSessionAlive = () => {
            if (this.closeGeneration !== gen) {
              throw new Error("Browser session was closed during takeover wait.");
            }
            if (isManaged && (!this.browser || this.browser.process.exitCode !== null)) {
              throw new Error("Managed browser process exited during takeover wait.");
            }
          };
          assertTakeoverSessionAlive();
          const timeoutMs = Math.min(Math.max(params.timeoutMs ?? 60_000, 500), 120_000);
          const started = Date.now();
          const hasSelectorOrTarget = Boolean(
            (params.selector && params.selector.trim()) ||
            (params.target && (params.target.selector || params.target.text || params.target.role || params.target.label || params.target.placeholder))
          );
          const spec = hasSelectorOrTarget
            ? normalizeTargetSpec(params.selector, params.target, resolveBrowserSelector)
            : null;
          const hasExplicitCondition = Boolean(
            params.urlContains || params.urlNotContains || params.text || params.textGone || spec
          );
          const startUrl = this.takeoverState?.startUrl || "";

          const checkExpr = `
            (function() {
              ${IN_PAGE_FINDER_JS}
              const spec = ${JSON.stringify(spec ? { cssSelector: spec.cssSelector, semantic: spec.semantic } : null)};
              const urlContains = ${JSON.stringify(params.urlContains ?? null)};
              const urlNotContains = ${JSON.stringify(params.urlNotContains ?? null)};
              const wantText = ${JSON.stringify(params.text ?? null)};
              const goneText = ${JSON.stringify(params.textGone ?? null)};
              const href = location.href || '';
              if (urlContains && !href.includes(urlContains)) return { matched: false, url: href, title: document.title };
              if (urlNotContains && href.includes(urlNotContains)) return { matched: false, url: href, title: document.title };
              if (spec) {
                const el = __nomsodFindElement(spec);
                if (!el || !__nomsodIsVisible(el)) return { matched: false, url: href, title: document.title };
              }
              if (wantText || goneText) {
                const bodyText = (document.body && (document.body.innerText || document.body.textContent)) || '';
                if (wantText && !bodyText.includes(wantText)) return { matched: false, url: href, title: document.title };
                if (goneText && bodyText.includes(goneText)) return { matched: false, url: href, title: document.title };
              }
              return { matched: true, url: href, title: document.title };
            })()
          `;

          let lastSafeUrl = startUrl;
          const port = this.requireActivePort("takeover wait");

          while (Date.now() - started < timeoutMs) {
            assertTakeoverSessionAlive();
            if (!this.hasReadyPageSession()) {
              try {
                const available = await this.targets(port);
                assertTakeoverSessionAlive();
                const survivor = available.find(t => t.id === this.activeTargetId) || available[0];
                if (survivor) {
                  await this.connectTarget(survivor, port);
                  assertTakeoverSessionAlive();
                }
              } catch (err) {
                assertTakeoverSessionAlive();
              }
            }

            if (this.hasReadyPageSession()) {
              try {
                const res = await this.send("Runtime.evaluate", { expression: checkExpr, returnByValue: true }, 4000);
                assertTakeoverSessionAlive();
                const val = res?.result?.value;
                if (val && typeof val === "object") {
                  lastSafeUrl = this.safeUrl(typeof val.url === "string" ? val.url : "");
                  const matched = hasExplicitCondition
                    ? val.matched === true
                    : Boolean(lastSafeUrl && startUrl && lastSafeUrl !== startUrl);
                  if (matched) {
                    return {
                      ok: true,
                      status: "completed",
                      profile: this.activeProfileName,
                      headless: this.headlessMode,
                      url: lastSafeUrl,
                      elapsedMs: Date.now() - started
                    };
                  }
                }
              } catch {
                assertTakeoverSessionAlive();
                // Tab may be mid-navigation or OAuth popup closing; retry on next tick.
              }
            }

            await new Promise(resolve => setTimeout(resolve, 400));
            assertTakeoverSessionAlive();
          }

          return {
            ok: true,
            status: "waiting",
            profile: this.activeProfileName,
            headless: this.headlessMode,
            url: lastSafeUrl,
            elapsedMs: Date.now() - started,
            message: "Still waiting for user action. Call browser_takeover(action='wait') again or browser_takeover(action='finish') once done."
          };
        }

        case "finish": {
          const prevProfile = this.takeoverState?.previousProfile ?? this.activeProfileName;
          this.takeoverState = null;

          if (!this.browser && this.attachedPort === null) {
            return {
              ok: true,
              status: "finished",
              profile: null,
              headless: this.headlessMode,
              url: "about:blank"
            };
          }

          const info = await this.readCurrentUrlAndTitle();
          if (params.returnToHeadless === true && this.attachedPort === null && this.browser && !this.headlessMode) {
            const reopenUrl = this.resolveNavigableCarryoverUrl(info.rawUrl);
            let cookiesToCarry: Array<Record<string, unknown>> = [];
            try {
              const ck = await this.send("Network.getAllCookies", {}, 5000);
              if (Array.isArray(ck?.cookies)) cookiesToCarry = ck.cookies;
            } catch {}
            await this.close();
            const reopened = await this.launchAndConnectManagedBrowser({
              headless: true,
              profileName: prevProfile,
              url: reopenUrl,
              cookiesToRestore: cookiesToCarry
            });
            return {
              ok: true,
              status: "finished",
              profile: this.activeProfileName,
              headless: true,
              url: reopened.url
            };
          }

          return {
            ok: true,
            status: "finished",
            profile: this.activeProfileName,
            headless: this.headlessMode,
            url: info.safeUrl
          };
        }

        default:
          throw new Error(`Unsupported browser_takeover action: ${String((params as any)?.action)}`);
      }
    });
  }

  public async record(params: BrowserRecordParams): Promise<Record<string, unknown>> {
    switch (params.action) {
      case "start":
        return { ...this.recorder.start({ redactAllInputs: params.redactAllInputs }), action: "start" };
      case "stop":
        return { ...this.recorder.stop(), action: "stop" };
      case "status":
        return { ...this.recorder.status(), action: "status" };
      case "clear":
        return { ...this.recorder.clear(), action: "clear" };
      case "export":
        return params.format === "skill_md"
          ? { ...this.recorder.exportSkillMd(params.skillName), action: "export" }
          : { ...this.recorder.exportStepsJson(), action: "export" };
      default:
        throw new Error(`Unsupported browser_record action: ${String((params as any)?.action)}`);
    }
  }

  public async close(): Promise<BrowserCloseResult> {
    if (this.closePromise) {
      return this.closePromise;
    }
    const task = this.closeInternal();
    this.closePromise = task;
    try {
      return await task;
    } finally {
      if (this.closePromise === task) {
        this.closePromise = null;
      }
    }
  }

  private async closeInternal(): Promise<BrowserCloseResult> {
    this.closeGeneration += 1;
    const myCloseGen = this.closeGeneration;
    this.clearIdleTimer();
    const wasAttached = this.attachedPort !== null;
    const browserToClose = this.browser;
    this.browser = null;
    const lockToRelease = this.activeProfileLock;
    this.activeProfileLock = null;

    try {
      if (browserToClose) {
        const gracefulClose = async () => {
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            await this.sendRaw("Browser.close", {}, 3000);
          }
        };
        try {
          await browserToClose.close({ gracefulClose });
        } catch {}
      }
    } finally {
      if (lockToRelease) {
        try {
          await lockToRelease.release();
        } catch {}
      }
    }

    if (this.closeGeneration === myCloseGen) {
      for (const [id, pending] of this.pendingRequests.entries()) {
        clearTimeout(pending.timer);
        pending.reject(new Error("Browser session closed"));
        this.pendingRequests.delete(id);
      }
      this.closeCurrentWs();

      this.activeProfileName = null;
      this.headlessMode = true;
      this.takeoverState = null;

      this.attachedPort = null;
      this.activeTargetId = null;
      this.browserWsUrl = null;
      this.activeSessionId = null;
      this.eventListeners.clear();
      this.consoleLogs = [];
      this.networkRequests = [];
      this.inflightRequests.clear();
      this.lastNetworkActivityAt = Date.now();
      this.refMetadata.clear();
      this.lastSnapshotUrl = null;
      this.lastSnapshotLines = [];
      this.hasErrors = false;
      this.activeDialog = null;
    }
    return { ok: true, message: wasAttached ? "Detached from Chrome; user browser remains running" : "Headless browser closed" };
  }
}

export const browserManager = new BrowserManager();

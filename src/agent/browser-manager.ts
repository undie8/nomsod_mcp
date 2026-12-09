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
  BrowserScreenshotParams,
  BrowserScreenshotResult,
  BrowserSnapshotParams,
  BrowserSnapshotResult,
  BrowserTypeParams,
  BrowserTypeResult,
  BrowserUploadFilesParams,
  BrowserUploadFilesResult
} from "../shared/browser-types.js";
import { launchBrowser, type LaunchedBrowser } from "./browser-launcher.js";
import { cuaManager } from "./cua-helper.js";

type BrowserNetworkRecord = {
  requestId: string; method?: string; url: string; type?: string;
  status?: number; error?: string; timestamp: number;
};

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
    { resolve: (val: any) => void; reject: (err: any) => void; timer: NodeJS.Timeout; method: string }
  >();
  private eventListeners = new Map<string, Set<(params: any) => void>>();
  private consoleLogs: BrowserConsoleLog[] = [];
  private hasErrors = false;
  private activeDialog: BrowserDialogInfo | null = null;

  private attachedPort: number | null = null;
  private activeTargetId: string | null = null;
  private browserWsUrl: string | null = null;
  private launchPromise: Promise<void> | null = null;
  private activeSessionId: string | null = null;
  private networkRequests: BrowserNetworkRecord[] = [];
  private idleTimer: NodeJS.Timeout | null = null;
  private activeOperations = 0;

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
    if (this.attachedPort !== null || !this.browser || this.activeOperations > 0) return;
    const idleMs = this.getHeadlessIdleMs();
    if (idleMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.attachedPort === null && this.browser && this.activeOperations === 0) {
        void this.close().catch(() => {});
      }
    }, idleMs);
    this.idleTimer.unref();
  }

  private touchHeadlessActivity(): void {
    if (this.attachedPort === null && this.browser) {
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
            if (/allow remote debugging|remote debugging|อนุญาตการแก้ไขข้อบกพร่อง|แก้ไขข้อบกพร่องจากระยะไกล/i.test(title)) {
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
            if (
              !win.dedicated &&
              !/allow remote debugging|remote debugging|อนุญาตการแก้ไขข้อบกพร่อง|แก้ไขข้อบกพร่องจากระยะไกล/i.test(treeText)
            ) {
              continue;
            }
            const snapMatch = /snapshot_id=([A-Za-z0-9_-]+)/.exec(treeText);
            const btnMatch = /\[(\d+)\]\s+Button\s+"(?:Allow|อนุญาต)"/i.exec(treeText);
            if (!snapMatch || !btnMatch) continue;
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
      const previous = this.ws;
      this.ws = null;
      try { previous.close(); } catch {}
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
      const failedWs = this.ws as WebSocket | null;
      if (failedWs) {
        this.ws = null;
        try { failedWs.close(); } catch {}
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

  private safeDiagnosticText(raw: string): string {
    return String(raw || "").slice(0, 1500)
      .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+/gi, "$1[REDACTED]")
      .replace(/((?:access_token|refresh_token|id_token|password|authorization|cookie)\s*[:=]\s*)(?:\"[^\"]*\"|'[^']*'|[^\s,;]+)/gi, "$1[REDACTED]")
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
      this.rememberRequest(requestId, {
        url: this.safeUrl(params.response?.url || ""),
        status: params.response?.status,
        type: params.type || "Other"
      });
    });
    this.on("Network.loadingFailed", (params: any) => {
      const requestId = String(params.requestId || "");
      if (!requestId) return;
      this.rememberRequest(requestId, {
        error: String(params.errorText || "Network loading failed").slice(0, 250)
      });
    });
  }

  private closeCurrentWs(): void {
    const previous = this.ws;
    this.ws = null;
    if (previous) {
      try {
        previous.close();
      } catch {}
    }
  }

  private async connectTarget(target: BrowserTargetInfo, port: number): Promise<void> {
    if (target.viaBrowserSession && this.browserWsUrl) {
      const endpoint = new URL(this.browserWsUrl);
      if (endpoint.protocol !== "ws:" ||
          !["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname) ||
          Number(endpoint.port) !== port) {
        throw new Error("Only loopback Chrome DevTools endpoints are allowed");
      }
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        this.closeCurrentWs();
        await this.connectWs(endpoint.toString());
      } else if (this.activeSessionId) {
        try {
          await this.sendRaw("Target.detachFromTarget", { sessionId: this.activeSessionId }, 5000);
        } catch {}
        this.activeSessionId = null;
      }
      const attached = await this.sendRaw("Target.attachToTarget", { targetId: target.id, flatten: true }, 10000);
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
    const endpoint = new URL(target.webSocketDebuggerUrl);
    if (endpoint.protocol !== "ws:" ||
        !["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname) ||
        Number(endpoint.port) !== port) {
      throw new Error("Only loopback Chrome DevTools endpoints are allowed");
    }
    this.browserWsUrl = null;
    this.activeSessionId = null;
    this.closeCurrentWs();
    await this.connectWs(endpoint.toString());
    this.activeTargetId = target.id;
    this.registerDiagnostics();
    await this.send("Page.enable");
    await this.send("Runtime.enable");
    await this.send("DOM.enable");
    await this.send("Network.enable", { maxTotalBufferSize: 1000000 });
  }

  private async ensureBrowser(): Promise<void> {
    if (this.hasReadyPageSession()) {
      this.touchHeadlessActivity();
      return;
    }
    if (this.launchPromise) {
      await this.launchPromise;
      if (this.hasReadyPageSession()) {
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
    if (this.browser) await this.close();
    const launchGen = this.closeGeneration;
    const launched = await launchBrowser({ headless: true });
    if (this.closeGeneration !== launchGen) {
      await launched.close().catch(() => {});
      throw new Error("Browser session closed during launch");
    }
    this.browser = launched;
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
      await this.close().catch(() => {});
      throw err;
    }
  }

  private closeGeneration = 0;

  private async connectWs(url: string, timeoutMs = 10000): Promise<void> {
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
        this.handleMessage(raw.toString());
      });

      ws.on("close", () => {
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
    this.activeOperations++;
    this.clearIdleTimer();
    try {
      return await this.sendRaw(method, params, timeoutMs, this.activeSessionId ?? undefined);
    } finally {
      this.activeOperations = Math.max(0, this.activeOperations - 1);
      this.scheduleHeadlessIdleClose();
    }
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

      this.pendingRequests.set(id, { resolve, reject, timer, method });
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
    await this.ensureBrowser();
    const timeoutMs = params.timeoutMs || 30000;
    const activeWs = this.ws;

    const readPageInfo = async (): Promise<BrowserNavigateResult> => {
      try {
        const evalRes = await this.send("Runtime.evaluate", {
          expression: "({ title: document.title, url: location.href })",
          returnByValue: true
        });
        const val = evalRes?.result?.value || {};
        return {
          ok: true,
          url: val.url || params.url,
          title: val.title || ""
        };
      } catch {
        return {
          ok: true,
          url: params.url,
          title: ""
        };
      }
    };

    return new Promise(async (resolve, reject) => {
      let settled = false;
      const onWsClose = () => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error(`CDP connection closed while navigating to ${params.url}`));
        }
      };

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error(`Navigation timeout after ${timeoutMs}ms for ${params.url}`));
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
            reject(new Error(`Navigation failed for ${params.url}: ${navRes.errorText}`));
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
  }

  public async click(params: BrowserClickParams): Promise<BrowserClickResult> {
    await this.ensureBrowser();
    const rawSelector = params.selector;
    const selector = resolveBrowserSelector(rawSelector);
    const isRef = selector !== rawSelector;
    const expr = `
      (function() {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { success: false, error: 'Element not found: ' + ${JSON.stringify(rawSelector)} + (${JSON.stringify(isRef)} ? ' (ref may be stale after page update; call browser_snapshot again)' : '') };
        el.scrollIntoView({ block: 'center', inline: 'center' });
        el.click();
        return { success: true };
      })()
    `;

    const res = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true }, params.timeoutMs || 30000);
    const val = res?.result?.value;
    if (!val || !val.success) {
      throw new Error(val?.error || `Failed to click selector: ${selector}`);
    }

    return { ok: true, selector };
  }

  public async type(params: BrowserTypeParams): Promise<BrowserTypeResult> {
    await this.ensureBrowser();
    const { selector: rawSelector, text, clearFirst = true } = params;
    const selector = resolveBrowserSelector(rawSelector);
    const isRef = selector !== rawSelector;
    const expr = `
      (function() {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { success: false, error: 'Element not found: ' + ${JSON.stringify(rawSelector)} + (${JSON.stringify(isRef)} ? ' (ref may be stale after page update; call browser_snapshot again)' : '') };
        el.scrollIntoView({ block: 'center', inline: 'center' });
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

          // Use native prototype setter so React 16/17/18 controlled inputs do not swallow the change
          const proto = el instanceof TextAreaCtor ? TextAreaCtor.prototype : InputCtor.prototype;
          const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
          if (descriptor && typeof descriptor.set === 'function') {
            descriptor.set.call(el, nextValue);
          } else {
            el.value = nextValue;
          }

          // Reset React internal _valueTracker so React sees prevValue !== nextValue on input event
          const tracker = el._valueTracker;
          if (tracker && typeof tracker.setValue === 'function') {
            tracker.setValue(prevValue);
          }

          const inputType = nextValue.length === 0 ? 'deleteContentBackward' : 'insertText';
          dispatchInputEvents(inputType, nextValue.length === 0 ? null : text);
          return { success: true, length: el.value.length };
        }

        if (el.isContentEditable) {
          if (clearFirst) {
            el.textContent = '';
          }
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

    const res = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true });
    const val = res?.result?.value;
    if (!val || !val.success) {
      throw new Error(val?.error || `Failed to type into selector: ${selector}`);
    }

    return { ok: true, selector, textLength: typeof val.length === "number" ? val.length : text.length };
  }

  public async snapshot(params: BrowserSnapshotParams = {}): Promise<BrowserSnapshotResult> {
    await this.ensureBrowser();
    const maxDepth = params.maxDepth || 4;
    const textOnly = params.textOnly === true;
    const selector = typeof params.selector === "string" && params.selector.trim()
      ? resolveBrowserSelector(params.selector.trim())
      : null;
    const defaultMaxChars = textOnly ? 32_000 : 4_000;
    const maxChars = typeof params.maxChars === "number" && Number.isFinite(params.maxChars)
      ? Math.min(Math.max(Math.trunc(params.maxChars), 200), 100_000)
      : defaultMaxChars;

    const expr = `
      (function() {
        const selector = ${JSON.stringify(selector)};
        const textOnly = ${textOnly ? "true" : "false"};
        const maxChars = ${maxChars};
        const root = selector ? document.querySelector(selector) : document.body;
        if (!root) {
          return {
            title: document.title,
            url: location.href,
            selectorMatched: false,
            htmlSnippet: '',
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
            textContent: raw.slice(0, maxChars),
            truncated: raw.length > maxChars,
            totalChars: raw.length
          };
        }
        function clearOldRefs() {
          document.querySelectorAll('[data-nomsod-ref]').forEach(el => el.removeAttribute('data-nomsod-ref'));
        }
        clearOldRefs();
        let refCounter = 0;
        const interactiveTags = new Set(['a', 'button', 'input', 'select', 'textarea']);
        const interactiveRoles = new Set(['button', 'textbox', 'combobox', 'menuitem', 'checkbox', 'radio', 'switch', 'tab', 'link']);
        function getTree(node, depth) {
          if (depth > ${maxDepth}) return '';
          if (!node) return '';
          if (node.nodeType === Node.TEXT_NODE) {
            const t = node.textContent ? node.textContent.trim() : '';
            return t ? t : '';
          }
          if (node.nodeType === Node.ELEMENT_NODE) {
            const tag = node.tagName.toLowerCase();
            if (['script', 'style', 'noscript', 'svg', 'path'].includes(tag)) return '';
            let attrs = '';
            const role = node.getAttribute('role') || '';
            const tabindex = node.getAttribute('tabindex');
            const isInteractive = interactiveTags.has(tag) ||
              interactiveRoles.has(role) ||
              node.isContentEditable ||
              (tabindex !== null && tabindex !== '-1');
            if (isInteractive) {
              const refId = 'e' + (++refCounter);
              node.setAttribute('data-nomsod-ref', refId);
              attrs += ' ref="@' + refId + '"';
            }
            if (node.id) attrs += ' id="' + node.id + '"';
            if (node.className && typeof node.className === 'string') attrs += ' class="' + node.className.trim() + '"';
            if (role) attrs += ' role="' + role + '"';
            if (node.getAttribute('aria-label')) attrs += ' aria-label="' + node.getAttribute('aria-label') + '"';
            if (tag === 'a' && node.href) attrs += ' href="' + node.href + '"';
            if (tag === 'button') attrs += ' button';
            // Do not reveal typed input values, passwords, or account identifiers in snapshots.
            if (tag === 'input' && node.type) attrs += ' type="' + node.type + '"';

            const children = Array.from(node.childNodes)
              .map(c => getTree(c, depth + 1))
              .filter(Boolean)
              .join(' ');
            return '<' + tag + attrs + '>' + (children ? ' ' + children : '') + '</' + tag + '>';
          }
          return '';
        }
        const html = getTree(root, 0);
        return {
          title: document.title,
          url: location.href,
          selectorMatched: true,
          htmlSnippet: html.slice(0, maxChars),
          truncated: html.length > maxChars,
          totalChars: html.length
        };
      })()
    `;

    const res = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true });
    const val = res?.result?.value || {};

    const result: BrowserSnapshotResult = {
      url: val.url || "",
      title: val.title || "",
      htmlSnippet: val.htmlSnippet || "",
      consoleLogs: [...this.consoleLogs],
      hasErrors: this.hasErrors
    };
    if (textOnly) {
      result.textContent = typeof val.textContent === "string" ? val.textContent : "";
    }
    if (selector !== null) {
      result.selectorMatched = Boolean(val.selectorMatched);
    }
    if (typeof val.truncated === "boolean") {
      result.truncated = val.truncated;
    }
    if (typeof val.totalChars === "number") {
      result.totalChars = val.totalChars;
    }
    return result;
  }

  public async screenshot(params: BrowserScreenshotParams = {}): Promise<BrowserScreenshotResult> {
    await this.ensureBrowser();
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
  }


  /** Attach only to a user-enabled local debugging port. Does not read cookies or passwords. */
  public async connect(params: { port: number; urlContains?: string }): Promise<{
    ok: boolean; mode: "attached"; port: number; targetId: string; url: string; title: string;
  }> {
    const port = params.port;
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error("CDP port must be an integer between 1024 and 65535");
    }
    if (this.browser) await this.close();
    try {
      const available = await this.targets(port);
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
      return {
        ok: true, mode: "attached", port, targetId: target.id,
        url: this.safeUrl(target.url), title: target.title
      };
    } catch (err) {
      if (this.ws) {
        try { this.ws.close(); } catch {}
        this.ws = null;
      }
      this.browserWsUrl = null;
      this.activeSessionId = null;
      this.activeTargetId = null;
      this.attachedPort = null;
      throw err;
    }
  }

  public async listTabs(): Promise<{
    mode: "attached" | "headless";
    tabs: Array<{ id: string; title: string; url: string; selected: boolean }>;
  }> {
    if (this.attachedPort === null && !this.browser) await this.ensureBrowser();
    const port = this.attachedPort ?? this.browser!.port;
    const tabs = await this.targets(port);
    return {
      mode: this.attachedPort !== null ? "attached" : "headless",
      tabs: tabs.map(t => ({
        id: t.id, title: t.title, url: this.safeUrl(t.url), selected: t.id === this.activeTargetId
      }))
    };
  }

  public async selectTab(targetId: string): Promise<{ ok: boolean; targetId: string; url: string }> {
    if (this.attachedPort === null && !this.browser) throw new Error("Connect to Chrome or navigate first");
    const port = this.attachedPort ?? this.browser!.port;
    const target = (await this.targets(port)).find(t => t.id === targetId);
    if (!target) throw new Error("Requested tab not found");
    await this.connectTarget(target, port);
    return { ok: true, targetId, url: this.safeUrl(target.url) };
  }

  public async hover(rawSelector: string): Promise<{ ok: boolean; selector: string }> {
    await this.ensureBrowser();
    const selector = resolveBrowserSelector(rawSelector);
    const expression = "(() => { const e=document.querySelector(" + JSON.stringify(selector) +
      "); if(!e) return null; e.scrollIntoView({block:'center'});" +
      "const r=e.getBoundingClientRect(); if(!r.width||!r.height) return null;" +
      "return {x:r.left+r.width/2,y:r.top+r.height/2}; })()";
    const result = await this.send("Runtime.evaluate", { expression, returnByValue: true });
    const point = result?.result?.value;
    if (!point) throw new Error("Hover target missing or hidden: " + rawSelector);
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
    return { ok: true, selector: rawSelector };
  }

  public async keypress(params: { key: string; modifiers?: Array<"Alt" | "Control" | "Meta" | "Shift"> }): Promise<{
    ok: boolean; key: string;
  }> {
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
    return { ok: true, key };
  }

  public async resize(params: { width: number; height: number; mobile?: boolean; deviceScaleFactor?: number }): Promise<{
    ok: boolean; width: number; height: number; mobile: boolean;
  }> {
    await this.ensureBrowser();
    const { width, height, mobile = false, deviceScaleFactor = 1 } = params;
    if (!Number.isInteger(width) || width < 240 || width > 3840 ||
        !Number.isInteger(height) || height < 240 || height > 2160 ||
        !Number.isFinite(deviceScaleFactor) || deviceScaleFactor < 0.5 || deviceScaleFactor > 4) {
      throw new Error("Invalid viewport size or device scale factor");
    }
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, mobile, deviceScaleFactor });
    return { ok: true, width, height, mobile };
  }

  public async waitFor(params: { selector: string; timeoutMs?: number; visible?: boolean }): Promise<{
    ok: boolean; selector: string; elapsedMs: number;
  }> {
    await this.ensureBrowser();
    const timeout = Math.min(Math.max(params.timeoutMs || 10000, 200), 30000);
    const started = Date.now();
    const resolvedSelector = resolveBrowserSelector(params.selector);
    const expression = "(() => {const el=document.querySelector(" + JSON.stringify(resolvedSelector) +
      "); if(!el) return false; if(!" + Boolean(params.visible) + ")return true;" +
      "const r=el.getBoundingClientRect(); const s=getComputedStyle(el);" +
      "return r.width>0&&r.height>0&&s.visibility!=='hidden'&&s.display!=='none'; })()";
    while (Date.now() - started < timeout) {
      const result = await this.send("Runtime.evaluate", { expression, returnByValue: true }, 5000);
      if (result?.result?.value === true) {
        return { ok: true, selector: params.selector, elapsedMs: Date.now() - started };
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    throw new Error("Timed out waiting for element: " + params.selector);
  }

  public async consoleMessages(params: { errorsOnly?: boolean; limit?: number } = {}): Promise<{
    count: number; messages: BrowserConsoleLog[];
  }> {
    await this.ensureBrowser();
    const messages = params.errorsOnly ? this.consoleLogs.filter(x => x.type === "error") : this.consoleLogs;
    const limit = Math.min(Math.max(params.limit || 50, 1), 200);
    return { count: messages.length, messages: messages.slice(-limit) };
  }

  public async networkMessages(params: { failuresOnly?: boolean; limit?: number } = {}): Promise<{
    count: number; requests: BrowserNetworkRecord[];
  }> {
    await this.ensureBrowser();
    const requests = params.failuresOnly
      ? this.networkRequests.filter(x => (x.status ?? 0) >= 400 || Boolean(x.error))
      : this.networkRequests;
    const limit = Math.min(Math.max(params.limit || 50, 1), 200);
    return { count: requests.length, requests: requests.slice(-limit) };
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
    const rawSelector = params.selector?.trim();
    if (!rawSelector) {
      throw new Error("selector is required");
    }
    const selector = resolveBrowserSelector(rawSelector);
    const isRef = selector !== rawSelector;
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
    const doc = await this.send("DOM.getDocument", { depth: 0 });
    const rootNodeId = doc?.root?.nodeId;
    if (typeof rootNodeId !== "number") {
      throw new Error("Failed to read browser DOM document");
    }
    const queried = await this.send("DOM.querySelector", { nodeId: rootNodeId, selector });
    const nodeId = queried?.nodeId;
    if (typeof nodeId !== "number" || nodeId === 0) {
      throw new Error(
        `File input not found for selector: ${rawSelector}${isRef ? " (ref may be stale after page update; call browser_snapshot again)" : ""}`
      );
    }
    await this.send("DOM.setFileInputFiles", { nodeId, files });
    return {
      ok: true,
      selector,
      fileCount: files.length
    };
  }

  public async close(): Promise<BrowserCloseResult> {
    this.closeGeneration += 1;
    this.clearIdleTimer();
    const wasAttached = this.attachedPort !== null;
    for (const [id, pending] of this.pendingRequests.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Browser session closed"));
      this.pendingRequests.delete(id);
    }
    this.closeCurrentWs();

    if (this.browser) {
      try {
        await this.browser.close();
      } catch {}
      this.browser = null;
    }

    this.attachedPort = null;
    this.activeTargetId = null;
    this.browserWsUrl = null;
    this.activeSessionId = null;
    this.eventListeners.clear();
    this.consoleLogs = [];
    this.networkRequests = [];
    this.hasErrors = false;
    this.activeDialog = null;
    return { ok: true, message: wasAttached ? "Detached from Chrome; user browser remains running" : "Headless browser closed" };
  }
}

export const browserManager = new BrowserManager();

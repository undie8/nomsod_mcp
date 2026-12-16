import { AsyncLocalStorage } from "node:async_hooks";
import WebSocket from "ws";
import type * as BT from "../shared/browser-types.js";
import type { LaunchedBrowser } from "./browser-launcher.js";
import type { CdpEventListener, CdpResponse } from "./browser-cdp-types.js";
import {
  type BrowserAuditResult,
  ensureBrowserInternalHelper,
  executeBrowserAudit,
  executeBrowserDialog
} from "./browser-lifecycle.js";
import type { ProfileLockHandle } from "./browser-profiles.js";
import { BrowserRecorder, type RecordCaptureContext } from "./browser-recorder.js";
import {
  normalizeTargetSpec,
  type RefSnapshotMeta
} from "./browser-dom-helpers.js";
import {
  assertLoopbackWsUrl as assertLoopbackWsUrlHelper,
  assertNavigableUrl as assertNavigableUrlHelper,
  createTargetViaBrowserWs as createTargetViaBrowserWsHelper,
  discoverBrowserWsUrl as discoverBrowserWsUrlHelper,
  safeUrl as safeUrlHelper,
  tryAutoApproveRemoteDebuggingDialog as tryAutoApproveRemoteDebuggingDialogHelper,
  type BrowserTargetInfo
} from "./browser-chrome-discovery.js";
import { clearWorkflowContinuations, executeBrowserSteps, type BrowserWorkflowDriver } from "./browser-workflow-runner.js";
import {
  bindBrowserDiagnostics,
  collectNetworkMessages,
  safeDiagnosticText as safeDiagnosticTextHelper,
  type BrowserNetworkRecord
} from "./browser-diagnostics.js";
import {
  executeBrowserScroll,
  executeBrowserSelectOption,
  executeBrowserUploadFiles,
  executeBrowserWaitFor,
  type BrowserPageActionsContext
} from "./browser-page-actions.js";
import { executeBrowserTakeover } from "./browser-takeover.js";
import {
  executeBrowserScreenshot,
  executeBrowserSnapshot,
  resolveBrowserFrameContext,
  type BrowserFrameAndSnapshotContext,
  type ResolvedFrameContext
} from "./browser-frame-and-snapshot.js";
import {
  dispatchTrustedMouseClick as dispatchTrustedMouseClickHelper,
  executeBrowserClick,
  executeBrowserDrag,
  executeBrowserHover,
  executeBrowserKeypress,
  executeBrowserResize,
  executeBrowserType,
  type BrowserInputActionsContext
} from "./browser-input-actions.js";
import {
  executeBrowserCloseTab,
  executeBrowserListTabs,
  executeBrowserNavigate,
  executeBrowserNewTab,
  executeBrowserSelectTab,
  type BrowserNavigationAndTabsContext
} from "./browser-navigation-and-tabs.js";
import { clearPendingHighlightTimer, hideOverlayHighlight, highlightBackendNodeViaOverlay } from "./browser-axtree.js";
import {
  BrowserNetworkMockController,
  executeBrowserEmulate,
  type Har12Export
} from "./browser-network-mock.js";
import { BrowserScreencastBuffer } from "./browser-screencast.js";
import { BrowserTabSessionRegistry } from "./browser-tab-ownership.js";
import { BrowserWebMcpController } from "./browser-webmcp.js";
import { executeHttpFirstReplay } from "./browser-http-replay.js";
import {
  executeBrowserProfile,
  executeBrowserRecord,
  launchAndConnectManagedBrowserHelper,
  readCurrentUrlAndTitleHelper,
  resolveNavigableCarryoverUrlHelper,
  type BrowserManagedSessionContext,
  type ManagedBrowserLaunchOptions
} from "./browser-managed-sessions.js";
import {
  closeBrowserInternalHelper,
  closeCurrentWsHelper,
  connectAttachedChromeHelper,
  connectTargetHelper,
  connectWsHelper,
  fetchTargetsHelper,
  handleCdpMessageHelper,
  targetsViaBrowserWsHelper,
  type BrowserCdpConnectionContext,
  type PendingCdpRequest
} from "./browser-cdp-connection.js";

import {
  normalizeBrowserKey,
  parseDevToolsActivePort,
  resolveBrowserSelector
} from "./browser-helpers.js";
export { normalizeBrowserKey, parseDevToolsActivePort, resolveBrowserSelector };

const MAX_PENDING_CDP_REQUESTS = 128;

export class BrowserManager {
  private browser: LaunchedBrowser | null = null;
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pendingRequests = new Map<number, PendingCdpRequest>();
  private readonly actionLockStorage = new AsyncLocalStorage<boolean>();
  private actionQueue: Promise<void> = Promise.resolve();
  private eventListeners = new Map<string, Set<CdpEventListener>>();
  private consoleLogs: BT.BrowserConsoleLog[] = [];
  private hasErrors = false;
  private activeDialog: BT.BrowserDialogInfo | null = null;

  private attachedPort: number | null = null;
  private activeTargetId: string | null = null;
  private browserWsUrl: string | null = null;
  private launchPromise: Promise<void> | null = null;
  private closePromise: Promise<BT.BrowserCloseResult> | null = null;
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
  private closeGeneration = 0;
  private tabRegistry = new BrowserTabSessionRegistry();
  private networkMockController = new BrowserNetworkMockController();
  private screencastBuffer = new BrowserScreencastBuffer();
  private webMcpController = new BrowserWebMcpController();
  private pendingRecordedHttp = new Map<string, { method: string; url: string; headers?: Record<string, string>; postData?: string; status?: number; mimeType?: string }>();

  private recordStep(rawStep: BT.BrowserStep, ctx?: RecordCaptureContext): void {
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

  private async withActionMutex<T>(fn: () => Promise<T>): Promise<T> {
    if (this.actionLockStorage.getStore() === true) {
      return fn();
    }
    const prev = this.actionQueue;
    let release!: () => void;
    const next = new Promise<void>(resolve => {
      release = resolve;
    });
    this.actionQueue = prev.then(() => next, () => next);
    await prev.catch(() => {});
    try {
      return await this.actionLockStorage.run(true, fn);
    } finally {
      release();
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

  private discoverBrowserWsUrl(port: number): Promise<string | null> { return discoverBrowserWsUrlHelper(port); }
  private tryAutoApproveRemoteDebuggingDialog(signal: AbortSignal): Promise<boolean> { return tryAutoApproveRemoteDebuggingDialogHelper(signal); }
  private createTargetViaBrowserWs(wsUrl: string, url: string): Promise<string> { return createTargetViaBrowserWsHelper(wsUrl, url); }
  private targetsViaBrowserWs(browserWsUrl: string): Promise<BrowserTargetInfo[]> { return targetsViaBrowserWsHelper(this.getConnectionContext(), browserWsUrl); }
  private connectionContextCache: BrowserCdpConnectionContext | null = null;

  private getConnectionContext(): BrowserCdpConnectionContext {
    if (this.connectionContextCache) return this.connectionContextCache;
    this.connectionContextCache = {
      getWs: () => this.ws,
      setWs: ws => { this.ws = ws; },
      getBrowser: () => this.browser,
      setBrowser: b => { this.browser = b; },
      getAttachedPort: () => this.attachedPort,
      setAttachedPort: port => { this.attachedPort = port; },
      getActiveTargetId: () => this.activeTargetId,
      setActiveTargetId: id => { this.activeTargetId = id; },
      getBrowserWsUrl: () => this.browserWsUrl,
      setBrowserWsUrl: url => { this.browserWsUrl = url; },
      getActiveSessionId: () => this.activeSessionId,
      setActiveSessionId: id => { this.activeSessionId = id; },
      getCloseGeneration: () => this.closeGeneration,
      bumpCloseGeneration: () => {
        this.closeGeneration += 1;
        return this.closeGeneration;
      },
      getPendingRequests: () => this.pendingRequests,
      getEventListeners: () => this.eventListeners,
      setActiveDialog: dialog => { this.activeDialog = dialog; },
      clearInflightRequests: () => { this.inflightRequests.clear(); },
      getActiveProfileLock: () => this.activeProfileLock,
      setActiveProfileLock: lock => { this.activeProfileLock = lock; },
      resetAllRuntimeState: () => {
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
        this.tabRegistry.reset();
        this.networkMockController.reset();
        this.screencastBuffer.reset();
        this.webMcpController.reset();
        this.pendingRecordedHttp.clear();
        clearPendingHighlightTimer();
        clearWorkflowContinuations();
      },
      clearIdleTimer: () => this.clearIdleTimer(),
      registerDiagnostics: () => this.registerDiagnostics(),
      discoverBrowserWsUrl: port => this.discoverBrowserWsUrl(port),
      tryAutoApproveRemoteDebuggingDialog: signal => this.tryAutoApproveRemoteDebuggingDialog(signal),
      assertLoopbackWsUrl: (wsUrl, port) => assertLoopbackWsUrlHelper(wsUrl, port),
      safeUrl: raw => safeUrlHelper(raw),
      send: (method, params, timeoutMs, sessionId) => this.send(method, params, timeoutMs, sessionId),
      sendRaw: (method, params, timeoutMs, sessionId) => this.sendRaw(method, params, timeoutMs, sessionId),
      closeCurrentWs: reason => this.closeCurrentWs(reason),
      connectWs: (url, timeoutMs) => this.connectWs(url, timeoutMs),
      handleMessage: data => this.handleMessage(data),
      connectTarget: (target, port) => this.connectTarget(target, port),
      targets: port => this.targets(port),
      close: () => this.close(),
      getLaunchPromise: () => this.launchPromise,
      setLaunchPromise: p => { this.launchPromise = p; },
      getClosePromise: () => this.closePromise,
      onOopifAttached: info => this.tabRegistry.registerOopifSession(info),
      onOopifDetached: sessionId => this.tabRegistry.removeOopifSession(sessionId),
      onPopupCreated: info => this.tabRegistry.recordPopup({ ...info, createdAt: Date.now() }),
      onTargetDestroyed: targetId => this.tabRegistry.markTabClosed(targetId),
      onBeforeTargetSwitch: async () => {
        this.webMcpController.reset();
        this.pendingRecordedHttp.clear();
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          await this.screencastBuffer.stopScreencast((m, p, t, s) => this.send(m, p, t, s));
          await hideOverlayHighlight((m, p, t, s) => this.send(m, p, t, s));
        } else {
          this.screencastBuffer.reset();
          clearPendingHighlightTimer();
        }
      },
      onConnectionClosed: () => {
        this.tabRegistry.clearOopifSessions();
        this.screencastBuffer.reset();
        this.webMcpController.reset();
        this.pendingRecordedHttp.clear();
        clearPendingHighlightTimer();
      },
      onWebMcpEnable: async () => {
        await this.webMcpController.enable((m, p, t, s) => this.send(m, p, t, s));
      }
    };
    return this.connectionContextCache;
  }

  private async targets(port: number): Promise<BrowserTargetInfo[]> {
    return fetchTargetsHelper(this.getConnectionContext(), port);
  }

  private assertNavigableUrl(raw: string): void {
    assertNavigableUrlHelper(raw, { attachedPort: this.attachedPort });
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
    this.tabRegistry.clearOopifSessions();
    this.networkMockController.reset();
    this.screencastBuffer.reset();
    this.webMcpController.reset();
    this.pendingRecordedHttp.clear();
    clearPendingHighlightTimer();
    this.webMcpController.bind((method, cb) => this.on(method, cb));
    bindBrowserDiagnostics({
      on: (method, cb) => this.on(method, cb),
      setActiveDialog: dialog => { this.activeDialog = dialog; },
      onTargetDetached: sessionId => {
        if (sessionId && sessionId === this.activeSessionId) {
          this.activeSessionId = null;
          this.activeTargetId = null;
        }
      },
      onTargetDestroyed: targetId => {
        if (targetId && targetId === this.activeTargetId) {
          this.activeSessionId = null;
          this.activeTargetId = null;
        }
      },
      clearInflightRequests: () => { this.inflightRequests.clear(); },
      setInflightRequest: (id, now) => { this.inflightRequests.set(id, now); },
      deleteInflightRequest: id => { this.inflightRequests.delete(id); },
      touchNetworkActivity: now => { this.lastNetworkActivityAt = now; },
      rememberRequest: (id, change) => this.rememberRequest(id, change),
      onHttpRequestCaptured: req => {
        if (!this.recorder.isActive()) return;
        this.pendingRecordedHttp.set(req.requestId, {
          method: req.method,
          url: req.url,
          headers: req.headers,
          postData: req.postData
        });
        if (this.pendingRecordedHttp.size > 100) {
          const oldest = this.pendingRecordedHttp.keys().next().value;
          if (oldest !== undefined) this.pendingRecordedHttp.delete(oldest);
        }
      },
      onHttpResponseCaptured: res => {
        const pending = this.pendingRecordedHttp.get(res.requestId);
        if (!pending) return;
        pending.status = res.status;
        pending.mimeType = res.mimeType;
        if (!/json/i.test(res.mimeType || "")) {
          this.pendingRecordedHttp.delete(res.requestId);
          if (this.recorder.isActive()) this.recorder.recordHttpRequest(pending);
        }
      },
      onHttpLoadingFinished: requestId => {
        const pending = this.pendingRecordedHttp.get(requestId);
        if (!pending) return;
        this.pendingRecordedHttp.delete(requestId);
        if (!this.recorder.isActive()) return;
        void this.send("Network.getResponseBody", { requestId }, 2000)
          .then(bodyRes => {
            const body = bodyRes && !bodyRes.base64Encoded && typeof bodyRes.body === "string" ? bodyRes.body : undefined;
            this.recorder.recordHttpRequest({ ...pending, responseBody: body });
          })
          .catch(() => { this.recorder.recordHttpRequest(pending); });
      },
      onHttpLoadingFailed: requestId => { this.pendingRecordedHttp.delete(requestId); },
      pushConsoleLog: (entry, isError) => {
        if (isError) this.hasErrors = true;
        this.consoleLogs.push(entry);
        if (this.consoleLogs.length > 200) this.consoleLogs.shift();
      }
    });
  }

  private closeCurrentWs(reason = "CDP WebSocket closed"): void {
    closeCurrentWsHelper(this.getConnectionContext(), reason);
  }

  private async connectTarget(target: BrowserTargetInfo, port: number): Promise<void> {
    return connectTargetHelper(this.getConnectionContext(), target, port);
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
    return ensureBrowserInternalHelper({
      hasReadyPageSession: () => this.hasReadyPageSession(),
      touchHeadlessActivity: () => this.touchHeadlessActivity(),
      clearIdleTimer: () => this.clearIdleTimer(),
      scheduleHeadlessIdleClose: () => this.scheduleHeadlessIdleClose(),
      getAttachedPort: () => this.attachedPort,
      getActiveTargetId: () => this.activeTargetId,
      getBrowser: () => this.browser,
      setBrowser: b => { this.browser = b; },
      setHeadlessMode: h => { this.headlessMode = h; },
      getCloseGeneration: () => this.closeGeneration,
      targets: port => this.targets(port),
      connectTarget: (target, port) => this.connectTarget(target, port),
      close: () => this.close()
    });
  }

  private async connectWs(url: string, timeoutMs = 10000): Promise<void> {
    return connectWsHelper(this.getConnectionContext(), url, timeoutMs);
  }

  private handleMessage(data: string): void {
    handleCdpMessageHelper(this.getConnectionContext(), data);
  }

  private async send(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 30000,
    sessionId?: string
  ): Promise<CdpResponse> {
    return this.withActiveOperation(() =>
      this.sendRaw(method, params, timeoutMs, sessionId ?? (this.activeSessionId ?? undefined))
    );
  }

  private async sendRaw(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 30000,
    sessionId?: string
  ): Promise<CdpResponse> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("CDP WebSocket is not connected");
    }
    if (this.pendingRequests.size >= MAX_PENDING_CDP_REQUESTS) {
      throw new Error(`CDP pending request limit (${MAX_PENDING_CDP_REQUESTS}) exceeded`);
    }

    const id = this.nextId++;
    const envelope: Record<string, unknown> = { id, method, params };
    if (sessionId) envelope.sessionId = sessionId;
    const payload = JSON.stringify(envelope);

    return new Promise<CdpResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`CDP command timeout: ${method} (id: ${id})`));
      }, timeoutMs);
      timer.unref();

      this.pendingRequests.set(id, {
        resolve: resolve as (val: unknown) => void,
        reject,
        timer,
        method,
        sessionId
      });
      this.ws!.send(payload, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pendingRequests.delete(id);
          reject(err);
        }
      });
    });
  }

  private on(method: string, callback: CdpEventListener): () => void {
    if (!this.eventListeners.has(method)) {
      this.eventListeners.set(method, new Set());
    }
    this.eventListeners.get(method)!.add(callback);
    return () => {
      this.eventListeners.get(method)?.delete(callback);
    };
  }

  private getNavigationAndTabsContext(): BrowserNavigationAndTabsContext {
    return {
      assertNavigableUrl: url => this.assertNavigableUrl(url),
      assertLoopbackWsUrl: (rawWsUrl, expectedPort) => assertLoopbackWsUrlHelper(rawWsUrl, expectedPort),
      safeUrl: raw => safeUrlHelper(raw),
      safeDiagnosticText: raw => safeDiagnosticTextHelper(raw),
      ensureBrowser: () => this.ensureBrowser(),
      requireActivePort: context => this.requireActivePort(context),
      getWs: () => this.ws,
      getBrowser: () => this.browser,
      getAttachedPort: () => this.attachedPort,
      getBrowserWsUrl: () => this.browserWsUrl,
      getActiveTargetId: () => this.activeTargetId,
      getCloseGeneration: () => this.closeGeneration,
      resetActiveSessionOnClose: reason => {
        this.closeCurrentWs(reason);
        this.activeSessionId = null;
        this.activeTargetId = null;
      },
      on: (event, listener) => this.on(event, listener),
      send: (method, params, timeoutMs, sessionId) => this.send(method, params, timeoutMs, sessionId),
      sendRaw: (method, params, timeoutMs, sessionId) => this.sendRaw(method, params, timeoutMs, sessionId),
      targets: port => this.targets(port),
      connectTarget: (target, port) => this.connectTarget(target, port),
      discoverBrowserWsUrl: port => this.discoverBrowserWsUrl(port),
      createTargetViaBrowserWs: (wsUrl, url) => this.createTargetViaBrowserWs(wsUrl, url),
      navigate: p => this.navigate(p),
      recordStep: step => this.recordStep(step),
      tabRegistry: this.tabRegistry,
      clearActiveTarget: () => {
        this.activeSessionId = null;
        this.activeTargetId = null;
      }
    };
  }

  private getManagedSessionContext(): BrowserManagedSessionContext {
    return {
      assertNavigableUrl: url => this.assertNavigableUrl(url),
      safeUrl: raw => safeUrlHelper(raw),
      getCloseGeneration: () => this.closeGeneration,
      getLaunchPromise: () => this.launchPromise,
      setLaunchPromise: p => { this.launchPromise = p; },
      getClosePromise: () => this.closePromise,
      getBrowser: () => this.browser,
      setBrowser: b => { this.browser = b; },
      getAttachedPort: () => this.attachedPort,
      getHeadlessMode: () => this.headlessMode,
      setHeadlessMode: v => { this.headlessMode = v; },
      getActiveProfileName: () => this.activeProfileName,
      setActiveProfileName: name => { this.activeProfileName = name; },
      getActiveProfileLock: () => this.activeProfileLock,
      setActiveProfileLock: lock => { this.activeProfileLock = lock; },
      isTakeoverActive: () => Boolean(this.takeoverState?.active),
      isRecordingActive: () => this.recorder.isActive(),
      hasReadyPageSession: () => this.hasReadyPageSession(),
      close: () => this.close(),
      targets: port => this.targets(port),
      connectTarget: (target, port) => this.connectTarget(target, port),
      send: (method, params, timeoutMs) => this.send(method, params, timeoutMs),
      navigate: p => this.navigate(p),
      scheduleHeadlessIdleClose: () => this.scheduleHeadlessIdleClose(),
      readCurrentUrlAndTitle: () => this.readCurrentUrlAndTitle(),
      launchAndConnectManagedBrowser: opts => this.launchAndConnectManagedBrowser(opts)
    };
  }

  public async navigate(params: BT.BrowserNavigateParams): Promise<BT.BrowserNavigateResult> {
    this.assertNavigableUrl(params.url);
    return this.withActionMutex(() =>
      this.withActiveOperation(() => executeBrowserNavigate(params, this.getNavigationAndTabsContext()))
    );
  }

  private buildTargetSpecWithHealing(selector?: string, target?: BT.BrowserSemanticTarget) {
    const spec = normalizeTargetSpec(selector, target, resolveBrowserSelector);
    let fallbackSemantic: BT.BrowserSemanticTarget | undefined;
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

  private getFrameAndSnapshotContext(): BrowserFrameAndSnapshotContext {
    return {
      ensureBrowser: () => this.ensureBrowser(),
      assertNoActiveDialog: () => this.assertNoActiveDialog(),
      send: (method, params, timeoutMs, sessionId) => this.send(method, params, timeoutMs, sessionId),
      safeUrl: raw => safeUrlHelper(raw),
      isAttachedMode: () => this.attachedPort !== null,
      getRefMetadata: () => this.refMetadata,
      getHasErrors: () => this.hasErrors,
      getConsoleLogs: () => this.consoleLogs,
      getLastSnapshot: () => ({ url: this.lastSnapshotUrl, lines: this.lastSnapshotLines }),
      setLastSnapshot: (url, lines) => {
        this.lastSnapshotUrl = url;
        this.lastSnapshotLines = lines;
      },
      getOopifSessions: () => this.tabRegistry.getOopifSessions(),
      getWebMcpTools: pageUrl =>
        this.webMcpController.getCompactToolsForSnapshot((m, p, t, s) => this.send(m, p, t, s), pageUrl)
    };
  }

  private getInputActionsContext(): BrowserInputActionsContext {
    return {
      ensureBrowser: () => this.ensureBrowser(),
      assertNoActiveDialog: () => this.assertNoActiveDialog(),
      send: (method, params, timeoutMs, sessionId) => this.send(method, params, timeoutMs, sessionId),
      on: (method, cb) => this.on(method, cb),
      resolveFrameContext: frame => this.resolveFrameContext(frame),
      buildTargetSpecWithHealing: (s, t) => this.buildTargetSpecWithHealing(s, t),
      getRefMeta: refId => (refId ? this.refMetadata.get(refId) : undefined),
      recordStep: (step, ctx) => this.recordStep(step, ctx),
      withRecordingSuppressed: fn => this.withRecordingSuppressed(fn),
      dispatchTrustedMouseClick: (x, y, button, clickCount) =>
        this.dispatchTrustedMouseClick(x, y, button, clickCount),
      keypress: p => this.keypress(p)
    };
  }

  private dispatchTrustedMouseClick(
    x: number,
    y: number,
    button: "left" | "right" | "middle" = "left",
    clickCount = 1
  ): Promise<void> {
    return dispatchTrustedMouseClickHelper(x, y, button, clickCount, {
      send: (method, params, timeoutMs) => this.send(method, params, timeoutMs),
      on: (method, cb) => this.on(method, cb)
    });
  }

  private resolveFrameContext(frame?: string | number): Promise<ResolvedFrameContext> {
    return resolveBrowserFrameContext(frame, this.getFrameAndSnapshotContext());
  }

  private runLocked<T>(fn: () => Promise<T>): Promise<T> {
    return this.withActionMutex(() => this.withActiveOperation(fn));
  }

  public async click(params: BT.BrowserClickParams): Promise<BT.BrowserClickResult> { return this.runLocked(() => executeBrowserClick(params, this.getInputActionsContext())); }
  public async type(params: BT.BrowserTypeParams): Promise<BT.BrowserTypeResult> { return this.runLocked(() => executeBrowserType(params, this.getInputActionsContext())); }
  public async snapshot(params: BT.BrowserSnapshotParams = {}): Promise<BT.BrowserSnapshotResult> { return this.withActiveOperation(() => executeBrowserSnapshot(params, this.getFrameAndSnapshotContext())); }
  public async screenshot(params: BT.BrowserScreenshotParams = {}): Promise<BT.BrowserScreenshotResult> { return this.withActiveOperation(() => executeBrowserScreenshot(params, this.getFrameAndSnapshotContext())); }

  /** Attach only to a user-enabled local debugging port. Does not read cookies or passwords. */
  public async connect(params: { port: number; urlContains?: string }): Promise<{ ok: boolean; mode: "attached"; port: number; targetId: string; url: string; title: string }> {
    return this.withActionMutex(() => connectAttachedChromeHelper(this.getConnectionContext(), params));
  }

  public async listTabs(): Promise<{ mode: "attached" | "headless"; tabs: BT.BrowserTabInfo[] }> { return this.withActiveOperation(() => executeBrowserListTabs(this.getNavigationAndTabsContext())); }
  public async selectTab(targetId: string, options?: { ownerId?: string; force?: boolean }): Promise<{ ok: boolean; targetId: string; url: string; ownerId?: string }> { return this.runLocked(() => executeBrowserSelectTab(targetId, this.getNavigationAndTabsContext(), options)); }
  public async closeTab(params: BT.BrowserCloseTabParams = {}): Promise<BT.BrowserCloseTabResult> { return this.runLocked(() => executeBrowserCloseTab(params, this.getNavigationAndTabsContext())); }

  public async newTab(params: BT.BrowserNewTabParams = {}): Promise<BT.BrowserNewTabResult> {
    const targetUrl = typeof params.url === "string" && params.url.trim() ? params.url.trim() : "about:blank";
    this.assertNavigableUrl(targetUrl);
    return this.runLocked(() => executeBrowserNewTab(params, this.getNavigationAndTabsContext()));
  }

  public async hover(rawSelectorOrParams: string | { selector?: string; target?: BT.BrowserSemanticTarget; frame?: string | number; force?: boolean; actionTimeoutMs?: number }): Promise<{ ok: boolean; selector: string }> { return this.runLocked(() => executeBrowserHover(rawSelectorOrParams, this.getInputActionsContext())); }
  public async drag(params: BT.BrowserDragParams): Promise<BT.BrowserDragResult> { return this.runLocked(() => executeBrowserDrag(params, this.getInputActionsContext())); }
  public async keypress(params: { key: string; modifiers?: BT.BrowserKeyModifier[] }): Promise<{ ok: boolean; key: string }> { return this.runLocked(() => executeBrowserKeypress(params, this.getInputActionsContext())); }
  public async resize(params: { width: number; height: number; mobile?: boolean; deviceScaleFactor?: number }): Promise<{ ok: boolean; width: number; height: number; mobile: boolean }> { return this.runLocked(() => executeBrowserResize(params, this.getInputActionsContext())); }

  private getPageActionsContext(): BrowserPageActionsContext {
    return {
      ensureBrowser: () => this.ensureBrowser(),
      assertNoActiveDialog: () => this.assertNoActiveDialog(),
      send: (method, params, timeoutMs, sessionId) => this.send(method, params, timeoutMs, sessionId),
      on: (method, cb) => this.on(method, cb),
      getActiveWs: () => this.ws,
      click: p => this.click(p),
      resolveFrameContext: frame => this.resolveFrameContext(frame),
      withRecordingSuppressed: fn => this.withRecordingSuppressed(fn),
      buildTargetSpecWithHealing: (s, t) => this.buildTargetSpecWithHealing(s, t),
      getRefMeta: refId => (refId ? this.refMetadata.get(refId) : undefined),
      recordStep: (step, ctx) => this.recordStep(step, ctx),
      pruneStaleInflightRequests: () => this.pruneStaleInflightRequests(),
      getInflightRequestCount: () => this.inflightRequests.size,
      getLastNetworkActivityAt: () => this.lastNetworkActivityAt
    };
  }

  public async waitFor(params: BT.BrowserWaitParams): Promise<BT.BrowserWaitResult> { return this.withActiveOperation(() => executeBrowserWaitFor(params, this.getPageActionsContext())); }
  public async scroll(params: BT.BrowserScrollParams = {}): Promise<BT.BrowserScrollResult> { return this.runLocked(() => executeBrowserScroll(params, this.getPageActionsContext())); }
  public async selectOption(params: BT.BrowserSelectParams): Promise<BT.BrowserSelectResult> { return this.runLocked(() => executeBrowserSelectOption(params, this.getPageActionsContext())); }

  public async consoleMessages(params: { errorsOnly?: boolean; limit?: number } = {}): Promise<{
    count: number; messages: BT.BrowserConsoleLog[];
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
    format?: "json" | "har";
  } = {}): Promise<{
    count: number;
    requests: BrowserNetworkRecord[];
    har?: Har12Export;
  }> {
    await this.ensureBrowser();
    return collectNetworkMessages(this.networkRequests, params, (m, p, t) => this.send(m, p, t));
  }

  public async networkMock(params: BT.BrowserNetworkMockParams): Promise<BT.BrowserNetworkMockResult> {
    return this.runLocked(async () => {
      await this.ensureBrowser();
      return this.networkMockController.execute(params, {
        send: (m, p, t, s) => this.send(m, p, t, s),
        on: (m, cb) => this.on(m, cb)
      });
    });
  }

  public async emulate(params: BT.BrowserEmulateParams): Promise<BT.BrowserEmulateResult> {
    return this.runLocked(async () => {
      await this.ensureBrowser();
      return executeBrowserEmulate(params, (m, p, t, s) => this.send(m, p, t, s));
    });
  }

  public async highlightElement(params: BT.BrowserHighlightParams): Promise<{
    ok: boolean;
    backendNodeId: number;
    highlighted: boolean;
  }> {
    return this.withActiveOperation(async () => {
      await this.ensureBrowser();
      let backendNodeId = params.backendNodeId;
      let sessionId: string | undefined;
      if (typeof backendNodeId !== "number" && params.selector) {
        const refMatch = /^@(e\d+)$/i.exec(params.selector.trim());
        if (refMatch) {
          const meta = this.refMetadata.get(refMatch[1].toLowerCase());
          backendNodeId = meta?.backendNodeId;
          sessionId = meta?.sessionId;
        }
      }
      if (typeof backendNodeId !== "number") {
        throw new Error("highlightElement requires a valid backendNodeId or an AXTree @eN snapshot ref");
      }
      return highlightBackendNodeViaOverlay({ ...params, backendNodeId, sessionId }, (m, p, t, s) =>
        this.send(m, p, t, s)
      );
    });
  }

  public async screencast(params: BT.BrowserScreencastParams): Promise<Record<string, unknown>> {
    return this.runLocked(async () => {
      await this.ensureBrowser();
      return this.screencastBuffer.execute(params, {
        send: (m, p, t, s) => this.send(m, p, t, s),
        on: (m, cb) => this.on(m, cb)
      });
    });
  }

  public getTabRegistry(): BrowserTabSessionRegistry { return this.tabRegistry; }
  public getScreencastBuffer(): BrowserScreencastBuffer { return this.screencastBuffer; }
  public getWebMcpController(): BrowserWebMcpController { return this.webMcpController; }

  private getWorkflowDriver(): BrowserWorkflowDriver {
    return {
      ensureBrowser: () => this.ensureBrowser(),
      navigate: p => this.navigate(p),
      click: p => this.click(p),
      type: p => this.type(p),
      keypress: p => this.keypress(p),
      hover: p => this.hover(p),
      drag: p => this.drag(p),
      scroll: p => this.scroll(p),
      selectOption: p => this.selectOption(p),
      waitFor: p => this.waitFor(p),
      uploadFiles: p => this.uploadFiles(p),
      snapshot: p => this.snapshot(p)
    };
  }

  public async webMcp(params: BT.BrowserWebMcpParams): Promise<BT.BrowserWebMcpListResult | BT.BrowserWebMcpInvokeResult> {
    return this.runLocked(async () => {
      await this.ensureBrowser();
      this.assertNoActiveDialog();
      return this.webMcpController.execute(params, (m, p, t, s) => this.send(m, p, t, s));
    });
  }

  public async replayFlow(params: BT.BrowserReplayFlowParams): Promise<BT.BrowserReplayFlowResult> {
    return this.runLocked(() =>
      executeHttpFirstReplay(params, {
        send: (m, p, t, s) => this.send(m, p, t, s),
        hasReadySession: () => this.hasReadyPageSession(),
        driver: this.getWorkflowDriver()
      })
    );
  }

  /** Lightweight, read-only accessibility, responsive and navigation performance check. */
  public async audit(): Promise<BrowserAuditResult> { return executeBrowserAudit(() => this.ensureBrowser(), (m, p, t) => this.send(m, p, t)); }

  public async dialog(params: BT.BrowserDialogParams): Promise<BT.BrowserDialogResult> {
    return executeBrowserDialog(params, {
      ensureBrowser: () => this.ensureBrowser(),
      getActiveDialog: () => this.activeDialog,
      setActiveDialog: d => { this.activeDialog = d; },
      send: (m, p, t) => this.send(m, p, t)
    });
  }

  public async uploadFiles(params: BT.BrowserUploadFilesParams): Promise<BT.BrowserUploadFilesResult> { return this.runLocked(() => executeBrowserUploadFiles(params, this.getPageActionsContext())); }
  public async runSteps(params: BT.BrowserRunStepsParams): Promise<BT.BrowserRunStepsResult> { return this.runLocked(() => executeBrowserSteps(params, this.getWorkflowDriver())); }

  private async readCurrentUrlAndTitle(): Promise<{ rawUrl: string; safeUrl: string; title: string }> {
    return readCurrentUrlAndTitleHelper({
      send: (m, p, t) => this.send(m, p, t),
      safeUrl: raw => safeUrlHelper(raw)
    });
  }

  private async launchAndConnectManagedBrowser(
    options: ManagedBrowserLaunchOptions
  ): Promise<{ url: string; title: string }> {
    return launchAndConnectManagedBrowserHelper(options, this.getManagedSessionContext());
  }

  public async profile(params: BT.BrowserProfileParams): Promise<Record<string, unknown>> {
    return this.withActionMutex(() =>
      this.withActiveOperation(() => executeBrowserProfile(params, this.getManagedSessionContext()))
    );
  }

  public async takeover(params: BT.BrowserTakeoverParams): Promise<BT.BrowserTakeoverResult> {
    return this.withActionMutex(() =>
      this.withActiveOperation(() =>
        executeBrowserTakeover(params, {
          assertNavigableUrl: url => this.assertNavigableUrl(url),
          safeUrl: raw => safeUrlHelper(raw),
          getHeadlessMode: () => this.headlessMode,
          getActiveProfileName: () => this.activeProfileName,
          getAttachedPort: () => this.attachedPort,
          getBrowser: () => this.browser,
          getCloseGeneration: () => this.closeGeneration,
          getActiveTargetId: () => this.activeTargetId,
          getTakeoverState: () => this.takeoverState,
          setTakeoverState: s => { this.takeoverState = s; },
          hasReadyPageSession: () => this.hasReadyPageSession(),
          readCurrentUrlAndTitle: () => this.readCurrentUrlAndTitle(),
          resolveNavigableCarryoverUrl: raw => resolveNavigableCarryoverUrlHelper(raw, url => this.assertNavigableUrl(url)),
          send: (m, p, t) => this.send(m, p, t),
          navigate: p => this.navigate(p),
          close: () => this.close(),
          launchAndConnectManagedBrowser: opts => this.launchAndConnectManagedBrowser(opts),
          requireActivePort: ctx => this.requireActivePort(ctx),
          targets: port => this.targets(port),
          connectTarget: (target, port) => this.connectTarget(target, port)
        })
      )
    );
  }

  public async record(params: BT.BrowserRecordParams): Promise<Record<string, unknown>> {
    return executeBrowserRecord(params, this.recorder);
  }

  public async close(): Promise<BT.BrowserCloseResult> {
    if (this.closePromise) {
      return this.closePromise;
    }
    const task = closeBrowserInternalHelper(this.getConnectionContext());
    this.closePromise = task;
    try {
      return await task;
    } finally {
      if (this.closePromise === task) {
        this.closePromise = null;
      }
    }
  }
}

export const browserManager = new BrowserManager();

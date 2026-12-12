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
  BrowserSnapshotParams,
  BrowserSnapshotResult,
  BrowserStep,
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
import type { ProfileLockHandle } from "./browser-profiles.js";
import { BrowserRecorder, type RecordCaptureContext } from "./browser-recorder.js";
import {
  normalizeTargetSpec,
  type RefSnapshotMeta
} from "./browser-dom-helpers.js";
import { buildAuditExpression } from "./browser-cdp-scripts.js";
import {
  assertLoopbackWsUrl as assertLoopbackWsUrlHelper,
  assertNavigableUrl as assertNavigableUrlHelper,
  createTargetViaBrowserWs as createTargetViaBrowserWsHelper,
  discoverBrowserWsUrl as discoverBrowserWsUrlHelper,
  safeUrl as safeUrlHelper,
  tryAutoApproveRemoteDebuggingDialog as tryAutoApproveRemoteDebuggingDialogHelper,
  type BrowserTargetInfo
} from "./browser-chrome-discovery.js";
import { executeBrowserSteps } from "./browser-workflow-runner.js";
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
  executeBrowserHover,
  executeBrowserKeypress,
  executeBrowserResize,
  executeBrowserType,
  type BrowserInputActionsContext
} from "./browser-input-actions.js";
import {
  executeBrowserListTabs,
  executeBrowserNavigate,
  executeBrowserNewTab,
  executeBrowserSelectTab,
  type BrowserNavigationAndTabsContext
} from "./browser-navigation-and-tabs.js";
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

export class BrowserManager {
  private browser: LaunchedBrowser | null = null;
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pendingRequests = new Map<number, PendingCdpRequest>();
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
  private closeGeneration = 0;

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
    return discoverBrowserWsUrlHelper(port);
  }

  private async tryAutoApproveRemoteDebuggingDialog(signal: AbortSignal): Promise<boolean> {
    return tryAutoApproveRemoteDebuggingDialogHelper(signal);
  }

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
      },
      clearIdleTimer: () => this.clearIdleTimer(),
      registerDiagnostics: () => this.registerDiagnostics(),
      discoverBrowserWsUrl: port => this.discoverBrowserWsUrl(port),
      tryAutoApproveRemoteDebuggingDialog: signal => this.tryAutoApproveRemoteDebuggingDialog(signal),
      assertLoopbackWsUrl: (wsUrl, port) => this.assertLoopbackWsUrl(wsUrl, port),
      safeUrl: raw => this.safeUrl(raw),
      send: (method, params, timeoutMs) => this.send(method, params, timeoutMs),
      sendRaw: (method, params, timeoutMs, sessionId) => this.sendRaw(method, params, timeoutMs, sessionId),
      closeCurrentWs: reason => this.closeCurrentWs(reason),
      connectWs: (url, timeoutMs) => this.connectWs(url, timeoutMs),
      handleMessage: data => this.handleMessage(data),
      connectTarget: (target, port) => this.connectTarget(target, port),
      targets: port => this.targets(port),
      close: () => this.close(),
      getLaunchPromise: () => this.launchPromise,
      setLaunchPromise: p => { this.launchPromise = p; },
      getClosePromise: () => this.closePromise
    };
    return this.connectionContextCache;
  }

  private async targetsViaBrowserWs(browserWsUrl: string): Promise<BrowserTargetInfo[]> {
    return targetsViaBrowserWsHelper(this.getConnectionContext(), browserWsUrl);
  }

  private async targets(port: number): Promise<BrowserTargetInfo[]> {
    return fetchTargetsHelper(this.getConnectionContext(), port);
  }

  private safeUrl(raw: string): string {
    return safeUrlHelper(raw);
  }

  private assertNavigableUrl(raw: string): void {
    assertNavigableUrlHelper(raw, { attachedPort: this.attachedPort });
  }

  private assertLoopbackWsUrl(wsUrl: string, port: number): URL {
    return assertLoopbackWsUrlHelper(wsUrl, port);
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
    return safeDiagnosticTextHelper(raw);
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

  private async connectWs(url: string, timeoutMs = 10000): Promise<void> {
    return connectWsHelper(this.getConnectionContext(), url, timeoutMs);
  }

  private handleMessage(data: string): void {
    handleCdpMessageHelper(this.getConnectionContext(), data);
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

  private getNavigationAndTabsContext(): BrowserNavigationAndTabsContext {
    return {
      assertNavigableUrl: url => this.assertNavigableUrl(url),
      assertLoopbackWsUrl: (rawWsUrl, expectedPort) => this.assertLoopbackWsUrl(rawWsUrl, expectedPort),
      safeUrl: raw => this.safeUrl(raw),
      safeDiagnosticText: raw => this.safeDiagnosticText(raw),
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
      send: (method, params, timeoutMs) => this.send(method, params, timeoutMs),
      sendRaw: (method, params, timeoutMs) => this.sendRaw(method, params, timeoutMs),
      targets: port => this.targets(port),
      connectTarget: (target, port) => this.connectTarget(target, port),
      discoverBrowserWsUrl: port => this.discoverBrowserWsUrl(port),
      createTargetViaBrowserWs: (wsUrl, url) => this.createTargetViaBrowserWs(wsUrl, url),
      navigate: p => this.navigate(p),
      recordStep: step => this.recordStep(step)
    };
  }

  private getManagedSessionContext(): BrowserManagedSessionContext {
    return {
      assertNavigableUrl: url => this.assertNavigableUrl(url),
      safeUrl: raw => this.safeUrl(raw),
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

  public async navigate(params: BrowserNavigateParams): Promise<BrowserNavigateResult> {
    this.assertNavigableUrl(params.url);
    return this.withActiveOperation(() => executeBrowserNavigate(params, this.getNavigationAndTabsContext()));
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

  private getFrameAndSnapshotContext(): BrowserFrameAndSnapshotContext {
    return {
      ensureBrowser: () => this.ensureBrowser(),
      assertNoActiveDialog: () => this.assertNoActiveDialog(),
      send: (method, params, timeoutMs) => this.send(method, params, timeoutMs),
      safeUrl: raw => this.safeUrl(raw),
      isAttachedMode: () => this.attachedPort !== null,
      getRefMetadata: () => this.refMetadata,
      getHasErrors: () => this.hasErrors,
      getConsoleLogs: () => this.consoleLogs,
      getLastSnapshot: () => ({ url: this.lastSnapshotUrl, lines: this.lastSnapshotLines }),
      setLastSnapshot: (url, lines) => {
        this.lastSnapshotUrl = url;
        this.lastSnapshotLines = lines;
      }
    };
  }

  private getInputActionsContext(): BrowserInputActionsContext {
    return {
      ensureBrowser: () => this.ensureBrowser(),
      assertNoActiveDialog: () => this.assertNoActiveDialog(),
      send: (method, params, timeoutMs) => this.send(method, params, timeoutMs),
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

  public async click(params: BrowserClickParams): Promise<BrowserClickResult> {
    return this.withActiveOperation(() => executeBrowserClick(params, this.getInputActionsContext()));
  }

  public async type(params: BrowserTypeParams): Promise<BrowserTypeResult> {
    return this.withActiveOperation(() => executeBrowserType(params, this.getInputActionsContext()));
  }

  public async snapshot(params: BrowserSnapshotParams = {}): Promise<BrowserSnapshotResult> {
    return this.withActiveOperation(() => executeBrowserSnapshot(params, this.getFrameAndSnapshotContext()));
  }

  public async screenshot(params: BrowserScreenshotParams = {}): Promise<BrowserScreenshotResult> {
    return this.withActiveOperation(() => executeBrowserScreenshot(params, this.getFrameAndSnapshotContext()));
  }

  /** Attach only to a user-enabled local debugging port. Does not read cookies or passwords. */
  public async connect(params: { port: number; urlContains?: string }): Promise<{
    ok: boolean; mode: "attached"; port: number; targetId: string; url: string; title: string;
  }> {
    return connectAttachedChromeHelper(this.getConnectionContext(), params);
  }

  public async listTabs(): Promise<{
    mode: "attached" | "headless";
    tabs: Array<{ id: string; title: string; url: string; selected: boolean }>;
  }> {
    return this.withActiveOperation(() => executeBrowserListTabs(this.getNavigationAndTabsContext()));
  }

  public async selectTab(targetId: string): Promise<{ ok: boolean; targetId: string; url: string }> {
    return this.withActiveOperation(() => executeBrowserSelectTab(targetId, this.getNavigationAndTabsContext()));
  }

  private async createTargetViaBrowserWs(wsUrl: string, url: string): Promise<string> {
    return createTargetViaBrowserWsHelper(wsUrl, url);
  }

  public async newTab(params: BrowserNewTabParams = {}): Promise<BrowserNewTabResult> {
    const targetUrl = typeof params.url === "string" && params.url.trim() ? params.url.trim() : "about:blank";
    this.assertNavigableUrl(targetUrl);
    return this.withActiveOperation(() => executeBrowserNewTab(params, this.getNavigationAndTabsContext()));
  }

  public async hover(
    rawSelectorOrParams: string | { selector?: string; target?: BrowserSemanticTarget }
  ): Promise<{ ok: boolean; selector: string }> {
    return this.withActiveOperation(() => executeBrowserHover(rawSelectorOrParams, this.getInputActionsContext()));
  }

  public async keypress(params: { key: string; modifiers?: Array<"Alt" | "Control" | "Meta" | "Shift"> }): Promise<{
    ok: boolean; key: string;
  }> {
    return this.withActiveOperation(() => executeBrowserKeypress(params, this.getInputActionsContext()));
  }

  public async resize(params: { width: number; height: number; mobile?: boolean; deviceScaleFactor?: number }): Promise<{
    ok: boolean; width: number; height: number; mobile: boolean;
  }> {
    return this.withActiveOperation(() => executeBrowserResize(params, this.getInputActionsContext()));
  }

  private getPageActionsContext(): BrowserPageActionsContext {
    return {
      ensureBrowser: () => this.ensureBrowser(),
      assertNoActiveDialog: () => this.assertNoActiveDialog(),
      send: (method, params, timeoutMs) => this.send(method, params, timeoutMs),
      on: (method, cb) => this.on(method, cb),
      getActiveWs: () => this.ws,
      click: p => this.click(p),
      withRecordingSuppressed: fn => this.withRecordingSuppressed(fn),
      buildTargetSpecWithHealing: (s, t) => this.buildTargetSpecWithHealing(s, t),
      getRefMeta: refId => (refId ? this.refMetadata.get(refId) : undefined),
      recordStep: (step, ctx) => this.recordStep(step, ctx),
      pruneStaleInflightRequests: () => this.pruneStaleInflightRequests(),
      getInflightRequestCount: () => this.inflightRequests.size,
      getLastNetworkActivityAt: () => this.lastNetworkActivityAt
    };
  }

  public async waitFor(params: BrowserWaitParams): Promise<BrowserWaitResult> {
    return this.withActiveOperation(() => executeBrowserWaitFor(params, this.getPageActionsContext()));
  }

  public async scroll(params: BrowserScrollParams = {}): Promise<BrowserScrollResult> {
    return this.withActiveOperation(() => executeBrowserScroll(params, this.getPageActionsContext()));
  }

  public async selectOption(params: BrowserSelectParams): Promise<BrowserSelectResult> {
    return this.withActiveOperation(() => executeBrowserSelectOption(params, this.getPageActionsContext()));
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
    return collectNetworkMessages(this.networkRequests, params, (m, p, t) => this.send(m, p, t));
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
    const expression = buildAuditExpression();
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
    return this.withActiveOperation(() => executeBrowserUploadFiles(params, this.getPageActionsContext()));
  }

  public async runSteps(params: BrowserRunStepsParams): Promise<BrowserRunStepsResult> {
    return this.withActiveOperation(() =>
      executeBrowserSteps(params, {
        ensureBrowser: () => this.ensureBrowser(),
        navigate: p => this.navigate(p),
        click: p => this.click(p),
        type: p => this.type(p),
        keypress: p => this.keypress(p),
        hover: p => this.hover(p),
        scroll: p => this.scroll(p),
        selectOption: p => this.selectOption(p),
        waitFor: p => this.waitFor(p),
        uploadFiles: p => this.uploadFiles(p),
        snapshot: p => this.snapshot(p)
      })
    );
  }

  private async readCurrentUrlAndTitle(): Promise<{ rawUrl: string; safeUrl: string; title: string }> {
    return readCurrentUrlAndTitleHelper({
      send: (m, p, t) => this.send(m, p, t),
      safeUrl: raw => this.safeUrl(raw)
    });
  }

  private resolveNavigableCarryoverUrl(rawUrl?: string | null): string {
    return resolveNavigableCarryoverUrlHelper(rawUrl, url => this.assertNavigableUrl(url));
  }

  private async launchAndConnectManagedBrowser(
    options: ManagedBrowserLaunchOptions
  ): Promise<{ url: string; title: string }> {
    return launchAndConnectManagedBrowserHelper(options, this.getManagedSessionContext());
  }

  public async profile(params: BrowserProfileParams): Promise<Record<string, unknown>> {
    return this.withActiveOperation(() => executeBrowserProfile(params, this.getManagedSessionContext()));
  }

  public async takeover(params: BrowserTakeoverParams): Promise<BrowserTakeoverResult> {
    return this.withActiveOperation(() =>
      executeBrowserTakeover(params, {
        assertNavigableUrl: url => this.assertNavigableUrl(url),
        safeUrl: raw => this.safeUrl(raw),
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
        resolveNavigableCarryoverUrl: raw => this.resolveNavigableCarryoverUrl(raw),
        send: (m, p, t) => this.send(m, p, t),
        navigate: p => this.navigate(p),
        close: () => this.close(),
        launchAndConnectManagedBrowser: opts => this.launchAndConnectManagedBrowser(opts),
        requireActivePort: ctx => this.requireActivePort(ctx),
        targets: port => this.targets(port),
        connectTarget: (target, port) => this.connectTarget(target, port)
      })
    );
  }

  public async record(params: BrowserRecordParams): Promise<Record<string, unknown>> {
    return executeBrowserRecord(params, this.recorder);
  }

  public async close(): Promise<BrowserCloseResult> {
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

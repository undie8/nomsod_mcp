import WebSocket from "ws";
import type { BrowserCloseResult, BrowserDialogInfo } from "../shared/browser-types.js";
import type { CdpEventListener, CdpSendFn, CdpSendRawFn } from "./browser-cdp-types.js";
import type { LaunchedBrowser } from "./browser-launcher.js";
import type { ProfileLockHandle } from "./browser-profiles.js";
import {
  fetchHttpDevToolsTargets,
  type BrowserTargetInfo
} from "./browser-chrome-discovery.js";

const TRANSIENT_EXEC_CONTEXT_RE =
  /Execution context was destroyed|Cannot find context with specified id|Inspected target navigated or closed/i;

export function isTransientExecutionContextError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return TRANSIENT_EXEC_CONTEXT_RE.test(msg);
}

export async function withExecutionContextRetry<T>(
  fn: () => Promise<T>,
  delayMs = 120
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!isTransientExecutionContextError(err)) {
      throw err;
    }
    if (delayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
    return await fn();
  }
}

export interface PendingCdpRequest {
  resolve: (val: unknown) => void;
  reject: (err: unknown) => void;
  timer: NodeJS.Timeout;
  method: string;
  sessionId?: string;
}

interface RawCdpTargetInfo {
  targetId?: unknown;
  type?: unknown;
  title?: unknown;
  url?: unknown;
}

function mapRawCdpTargetInfos(raw: unknown): BrowserTargetInfo[] {
  const infos = Array.isArray(raw) ? (raw as RawCdpTargetInfo[]) : [];
  return infos
    .filter((item): item is RawCdpTargetInfo & { targetId: string; type: string } =>
      Boolean(item && item.type === "page" && typeof item.targetId === "string"))
    .map((item) => ({
      id: item.targetId,
      type: item.type,
      title: typeof item.title === "string" ? item.title : "",
      url: typeof item.url === "string" ? item.url : "",
      viaBrowserSession: true
    }));
}

export interface BrowserCdpConnectionContext {
  getWs: () => WebSocket | null;
  setWs: (ws: WebSocket | null) => void;
  getBrowser: () => LaunchedBrowser | null;
  setBrowser: (b: LaunchedBrowser | null) => void;
  getAttachedPort: () => number | null;
  setAttachedPort: (port: number | null) => void;
  getActiveTargetId: () => string | null;
  setActiveTargetId: (id: string | null) => void;
  getBrowserWsUrl: () => string | null;
  setBrowserWsUrl: (url: string | null) => void;
  getActiveSessionId: () => string | null;
  setActiveSessionId: (id: string | null) => void;
  getCloseGeneration: () => number;
  bumpCloseGeneration: () => number;
  getPendingRequests: () => Map<number, PendingCdpRequest>;
  getEventListeners: () => Map<string, Set<CdpEventListener>>;
  setActiveDialog: (dialog: BrowserDialogInfo | null) => void;
  clearInflightRequests: () => void;
  getActiveProfileLock: () => ProfileLockHandle | null;
  setActiveProfileLock: (lock: ProfileLockHandle | null) => void;
  resetAllRuntimeState: () => void;
  clearIdleTimer: () => void;
  registerDiagnostics: () => void;
  discoverBrowserWsUrl: (port: number) => Promise<string | null>;
  tryAutoApproveRemoteDebuggingDialog: (signal: AbortSignal) => Promise<boolean>;
  assertLoopbackWsUrl: (wsUrl: string, port: number) => URL;
  safeUrl: (raw: string) => string;
  send: CdpSendFn;
  sendRaw: CdpSendRawFn;
  closeCurrentWs: (reason?: string) => void;
  connectWs: (url: string, timeoutMs?: number) => Promise<void>;
  handleMessage: (data: string) => void;
  connectTarget: (target: BrowserTargetInfo, port: number) => Promise<void>;
  targets: (port: number) => Promise<BrowserTargetInfo[]>;
  close: () => Promise<BrowserCloseResult>;
  getLaunchPromise: () => Promise<void> | null;
  setLaunchPromise: (p: Promise<void> | null) => void;
  getClosePromise: () => Promise<BrowserCloseResult> | null;
  onOopifAttached?: (info: { sessionId: string; targetId: string; url: string; title: string; parentSessionId?: string }) => void;
  onOopifDetached?: (sessionId: string) => void;
  onPopupCreated?: (info: { targetId: string; openerId?: string; url: string; title: string }) => void;
  onTargetDestroyed?: (targetId: string) => void;
  onBeforeTargetSwitch?: () => Promise<void>;
  onConnectionClosed?: () => void;
  onWebMcpEnable?: () => Promise<void>;
}

export function closeCurrentWsHelper(
  ctx: BrowserCdpConnectionContext,
  reason = "CDP WebSocket closed"
): void {
  const previous = ctx.getWs();
  ctx.setWs(null);
  const pendingRequests = ctx.getPendingRequests();
  for (const [id, pending] of pendingRequests.entries()) {
    clearTimeout(pending.timer);
    pending.reject(new Error(`${reason} while waiting for ${pending.method}`));
    pendingRequests.delete(id);
  }
  if (previous) {
    try {
      previous.close();
    } catch {}
  }
}

export async function targetsViaBrowserWsHelper(
  ctx: BrowserCdpConnectionContext,
  wsUrl: string
): Promise<BrowserTargetInfo[]> {
  const ws = ctx.getWs();
  const canReuseWs = ctx.getBrowserWsUrl() === wsUrl && ws && ws.readyState === WebSocket.OPEN;
  if (canReuseWs) {
    const res = await ctx.sendRaw("Target.getTargets", {}, 10000);
    return mapRawCdpTargetInfos(res?.targetInfos);
  }

  // Open and REUSE a single persistent browser-level WebSocket so Chrome 136+
  // remote debugging only prompts once (and can be auto-approved while pending).
  if (ctx.getWs()) {
    ctx.closeCurrentWs("replacing browser websocket");
  }
  ctx.setActiveSessionId(null);

  const abortController = new AbortController();
  const autoApprovePromise = ctx.tryAutoApproveRemoteDebuggingDialog(abortController.signal).catch(() => false);
  try {
    await ctx.connectWs(wsUrl, 15000);
    ctx.setBrowserWsUrl(wsUrl);
    const res = await ctx.sendRaw("Target.getTargets", {}, 15000);
    return mapRawCdpTargetInfos(res?.targetInfos);
  } catch (err: unknown) {
    if (ctx.getWs()) {
      ctx.closeCurrentWs("replacing browser websocket");
    }
    ctx.setBrowserWsUrl(null);
    ctx.setActiveSessionId(null);
    const msg = err instanceof Error ? err.message : String(err || "");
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

export async function fetchTargetsHelper(
  ctx: BrowserCdpConnectionContext,
  port: number
): Promise<BrowserTargetInfo[]> {
  const httpTargets = await fetchHttpDevToolsTargets(port);
  if (httpTargets) return httpTargets;

  const browserWsUrl = await ctx.discoverBrowserWsUrl(port);
  if (browserWsUrl) {
    const targets = await targetsViaBrowserWsHelper(ctx, browserWsUrl);
    ctx.setBrowserWsUrl(browserWsUrl);
    return targets;
  }

  throw new Error("Chrome DevTools not responding on localhost port " + port);
}

export async function connectTargetHelper(
  ctx: BrowserCdpConnectionContext,
  target: BrowserTargetInfo,
  port: number
): Promise<void> {
  const gen = ctx.getCloseGeneration();
  await ctx.onBeforeTargetSwitch?.().catch(() => {});
  const browserWsUrl = ctx.getBrowserWsUrl();
  if (target.viaBrowserSession && browserWsUrl) {
    const endpoint = ctx.assertLoopbackWsUrl(browserWsUrl, port);
    const ws = ctx.getWs();
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      ctx.closeCurrentWs();
      await ctx.connectWs(endpoint.toString());
    } else if (ctx.getActiveSessionId()) {
      try {
        await ctx.sendRaw("Target.detachFromTarget", { sessionId: ctx.getActiveSessionId() }, 5000);
      } catch {}
      ctx.setActiveSessionId(null);
    }
    if (ctx.getCloseGeneration() !== gen) {
      ctx.closeCurrentWs("Browser session closed during target attach");
      throw new Error("Browser session closed while attaching target");
    }
    const attached = await ctx.sendRaw("Target.attachToTarget", { targetId: target.id, flatten: true }, 10000);
    if (ctx.getCloseGeneration() !== gen) {
      ctx.closeCurrentWs("Browser session closed during target attach");
      throw new Error("Browser session closed while attaching target");
    }
    if (!attached?.sessionId || typeof attached.sessionId !== "string") {
      throw new Error("Failed to attach CDP session to selected Chrome tab");
    }
    ctx.setActiveSessionId(attached.sessionId);
    ctx.setActiveTargetId(target.id);
    ctx.registerDiagnostics();
    await Promise.all([
      ctx.send("Page.enable"),
      ctx.send("Runtime.enable"),
      ctx.send("DOM.enable"),
      ctx.send("Network.enable", { maxTotalBufferSize: 1000000 }),
      ctx.send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true
      }).catch(() => {}),
      ctx.sendRaw("Target.setDiscoverTargets", { discover: true }, 5000).catch(() => {}),
      ctx.onWebMcpEnable?.().catch(() => {})
    ]);
    return;
  }

  if (!target.webSocketDebuggerUrl) throw new Error("Selected Chrome tab does not expose a CDP endpoint");
  const endpoint = ctx.assertLoopbackWsUrl(target.webSocketDebuggerUrl, port);
  ctx.setBrowserWsUrl(null);
  ctx.setActiveSessionId(null);
  ctx.closeCurrentWs();
  await ctx.connectWs(endpoint.toString());
  if (ctx.getCloseGeneration() !== gen) {
    ctx.closeCurrentWs("Browser session closed during target attach");
    throw new Error("Browser session closed while attaching target");
  }
  ctx.setActiveTargetId(target.id);
  ctx.registerDiagnostics();
  await Promise.all([
    ctx.send("Page.enable"),
    ctx.send("Runtime.enable"),
    ctx.send("DOM.enable"),
    ctx.send("Network.enable", { maxTotalBufferSize: 1000000 }),
    ctx.send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true
    }).catch(() => {}),
    ctx.send("Target.setDiscoverTargets", { discover: true }, 5000).catch(() => {}),
    ctx.onWebMcpEnable?.().catch(() => {})
  ]);
}

export async function connectWsHelper(
  ctx: BrowserCdpConnectionContext,
  url: string,
  timeoutMs = 10000
): Promise<void> {
  const gen = ctx.getCloseGeneration();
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
      if (ctx.getCloseGeneration() !== gen) {
        settled = true;
        try { ws.close(); } catch {
          try { ws.terminate(); } catch {}
        }
        reject(new Error("Browser session closed while connecting WebSocket"));
        return;
      }
      settled = true;
      ctx.setWs(ws);
      resolve();
    });

    ws.on("error", (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(err);
    });

    ws.on("message", (raw) => {
      if (ctx.getWs() !== ws) return;
      ctx.handleMessage(raw.toString());
    });

    ws.on("close", () => {
      if (!settled) {
        clearTimeout(timer);
        settled = true;
        reject(new Error("CDP WebSocket closed before connection opened"));
        return;
      }
      if (ctx.getWs() !== ws) return;
      const pendingRequests = ctx.getPendingRequests();
      for (const [, pending] of pendingRequests.entries()) {
        clearTimeout(pending.timer);
        pending.reject(new Error(`CDP connection closed while waiting for ${pending.method}`));
      }
      pendingRequests.clear();
      ctx.setWs(null);
      ctx.setActiveSessionId(null);
      ctx.setActiveTargetId(null);
      ctx.onConnectionClosed?.();
    });
  });
}

export function handleCdpMessageHelper(ctx: BrowserCdpConnectionContext, data: string): void {
  let msg: {
    id?: number;
    error?: { message?: string };
    result?: unknown;
    method?: string;
    sessionId?: string;
    params?: Record<string, unknown>;
  };
  try {
    msg = JSON.parse(data) as typeof msg;
  } catch {
    return;
  }

  const pendingRequests = ctx.getPendingRequests();
  if (msg.id !== undefined) {
    const pending = pendingRequests.get(msg.id);
    if (pending) {
      clearTimeout(pending.timer);
      pendingRequests.delete(msg.id);
      if (msg.error) {
        pending.reject(new Error(`CDP Error [${pending.method}]: ${msg.error.message}`));
      } else {
        pending.resolve(msg.result);
      }
    }
    return;
  }

  if (msg.method) {
    if (msg.method === "Target.attachedToTarget") {
      const childSessionId = typeof msg.params?.sessionId === "string" ? msg.params.sessionId : "";
      const targetInfo =
        msg.params?.targetInfo && typeof msg.params.targetInfo === "object"
          ? (msg.params.targetInfo as Record<string, unknown>)
          : null;
      const targetType = typeof targetInfo?.type === "string" ? targetInfo.type : "";
      const targetId = typeof targetInfo?.targetId === "string" ? targetInfo.targetId : "";
      const url = typeof targetInfo?.url === "string" ? targetInfo.url : "";
      const title = typeof targetInfo?.title === "string" ? targetInfo.title : "";
      const openerId = typeof targetInfo?.openerId === "string" ? targetInfo.openerId : undefined;
      if (childSessionId && targetId && targetType === "iframe") {
        ctx.onOopifAttached?.({
          sessionId: childSessionId,
          targetId,
          url,
          title,
          parentSessionId: msg.sessionId
        });
        void Promise.all([
          ctx.sendRaw("Runtime.enable", {}, 5000, childSessionId).catch(() => {}),
          ctx.sendRaw("DOM.enable", {}, 5000, childSessionId).catch(() => {}),
          ctx.sendRaw("Page.enable", {}, 5000, childSessionId).catch(() => {}),
          ctx.sendRaw("Target.setAutoAttach", {
            autoAttach: true,
            waitForDebuggerOnStart: false,
            flatten: true
          }, 5000, childSessionId).catch(() => {})
        ]);
      } else if (targetId && targetType === "page" && openerId) {
        ctx.onPopupCreated?.({ targetId, openerId, url, title });
      }
    }
    if (msg.method === "Target.targetCreated") {
      const targetInfo =
        msg.params?.targetInfo && typeof msg.params.targetInfo === "object"
          ? (msg.params.targetInfo as Record<string, unknown>)
          : null;
      const targetType = typeof targetInfo?.type === "string" ? targetInfo.type : "";
      const targetId = typeof targetInfo?.targetId === "string" ? targetInfo.targetId : "";
      const openerId = typeof targetInfo?.openerId === "string" ? targetInfo.openerId : undefined;
      if (targetId && targetType === "page" && openerId) {
        ctx.onPopupCreated?.({
          targetId,
          openerId,
          url: typeof targetInfo?.url === "string" ? targetInfo.url : "",
          title: typeof targetInfo?.title === "string" ? targetInfo.title : ""
        });
      }
    }
    if (msg.method === "Target.targetDestroyed") {
      const destroyedTargetId = typeof msg.params?.targetId === "string" ? msg.params.targetId : "";
      if (destroyedTargetId) {
        ctx.onTargetDestroyed?.(destroyedTargetId);
      }
    }
    if (msg.method === "Target.detachedFromTarget") {
      const detachedSessionId = typeof msg.params?.sessionId === "string" ? msg.params.sessionId : null;
      const detachedTargetId = typeof msg.params?.targetId === "string" ? msg.params.targetId : null;
      if (detachedSessionId) {
        ctx.onOopifDetached?.(detachedSessionId);
        for (const [id, pending] of pendingRequests.entries()) {
          if (pending.sessionId === detachedSessionId) {
            clearTimeout(pending.timer);
            pendingRequests.delete(id);
            pending.reject(new Error(`CDP target detached while waiting for ${pending.method}`));
          }
        }
      }
      const currentSessionId = ctx.getActiveSessionId();
      const matchesSession = Boolean(detachedSessionId && detachedSessionId === currentSessionId);
      const matchesTarget = Boolean(detachedTargetId && detachedTargetId === ctx.getActiveTargetId());
      if (matchesSession || matchesTarget) {
        const matchedSessionId = currentSessionId ?? detachedSessionId;
        ctx.setActiveSessionId(null);
        ctx.setActiveTargetId(null);
        ctx.setActiveDialog(null);
        ctx.clearInflightRequests();
        for (const [id, pending] of pendingRequests.entries()) {
          const belongsToDetachedSession = matchedSessionId
            ? pending.sessionId === matchedSessionId
            : ctx.getBrowserWsUrl() === null;
          if (belongsToDetachedSession) {
            clearTimeout(pending.timer);
            pendingRequests.delete(id);
            pending.reject(new Error(`CDP target detached while waiting for ${pending.method}`));
          }
        }
      }
    }
    const activeSessionId = ctx.getActiveSessionId();
    if (msg.sessionId && msg.sessionId !== activeSessionId) {
      return;
    }
    const listeners = ctx.getEventListeners().get(msg.method);
    if (listeners) {
      for (const cb of listeners) {
        try {
          cb(msg.params ?? {});
        } catch {}
      }
    }
  }
}

export async function connectAttachedChromeHelper(
  ctx: BrowserCdpConnectionContext,
  params: { port: number; urlContains?: string }
): Promise<{
  ok: boolean;
  mode: "attached";
  port: number;
  targetId: string;
  url: string;
  title: string;
}> {
  const port = params.port;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error("CDP port must be an integer between 1024 and 65535");
  }
  const entryGen = ctx.getCloseGeneration();
  while (ctx.getLaunchPromise() || ctx.getClosePromise()) {
    const closeP = ctx.getClosePromise();
    if (closeP) {
      await closeP.catch(() => {});
    }
    const launchP = ctx.getLaunchPromise();
    if (launchP) {
      await launchP.catch(() => {});
    }
  }
  if (ctx.getCloseGeneration() !== entryGen) {
    throw new Error("Browser session closed during connect");
  }
  let connectResult!: {
    ok: boolean;
    mode: "attached";
    port: number;
    targetId: string;
    url: string;
    title: string;
  };
  const task = (async () => {
    if (ctx.getBrowser()) await ctx.close();
    const gen = ctx.getCloseGeneration();
    try {
      const available = await ctx.targets(port);
      if (ctx.getCloseGeneration() !== gen) {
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
      ctx.clearIdleTimer();
      ctx.setAttachedPort(port);
      await ctx.connectTarget(target, port);
      if (ctx.getCloseGeneration() !== gen) {
        throw new Error("Browser session closed during connect");
      }
      connectResult = {
        ok: true,
        mode: "attached",
        port,
        targetId: target.id,
        url: ctx.safeUrl(target.url),
        title: target.title
      };
    } catch (err) {
      ctx.closeCurrentWs("Browser connect failed");
      ctx.setBrowserWsUrl(null);
      ctx.setActiveSessionId(null);
      ctx.setActiveTargetId(null);
      ctx.setAttachedPort(null);
      throw err;
    }
  })();
  ctx.setLaunchPromise(task);
  try {
    await task;
    return connectResult;
  } finally {
    if (ctx.getLaunchPromise() === task) {
      ctx.setLaunchPromise(null);
    }
  }
}

export async function closeBrowserInternalHelper(
  ctx: BrowserCdpConnectionContext
): Promise<BrowserCloseResult> {
  const myCloseGen = ctx.bumpCloseGeneration();
  ctx.clearIdleTimer();
  const wasAttached = ctx.getAttachedPort() !== null;
  const browserToClose = ctx.getBrowser();
  ctx.setBrowser(null);
  const lockToRelease = ctx.getActiveProfileLock();
  ctx.setActiveProfileLock(null);

  try {
    if (browserToClose) {
      const gracefulClose = async () => {
        const ws = ctx.getWs();
        if (ws && ws.readyState === WebSocket.OPEN) {
          await ctx.sendRaw("Browser.close", {}, 3000);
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

  if (ctx.getCloseGeneration() === myCloseGen) {
    const pendingRequests = ctx.getPendingRequests();
    for (const [id, pending] of pendingRequests.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Browser session closed"));
      pendingRequests.delete(id);
    }
    ctx.closeCurrentWs();
    ctx.resetAllRuntimeState();
  }
  return {
    ok: true,
    message: wasAttached
      ? "Detached from Chrome; user browser remains running"
      : "Headless browser closed"
  };
}

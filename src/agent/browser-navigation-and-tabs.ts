import WebSocket from "ws";
import type {
  BrowserCloseTabParams,
  BrowserCloseTabResult,
  BrowserNavigateParams,
  BrowserNavigateResult,
  BrowserNewTabParams,
  BrowserNewTabResult,
  BrowserStep,
  BrowserTabInfo
} from "../shared/browser-types.js";
import type { LaunchedBrowser } from "./browser-launcher.js";
import type { BrowserTargetInfo } from "./browser-chrome-discovery.js";
import { asCdpRecord, type CdpEventListener, type CdpSendFn } from "./browser-cdp-types.js";
import type { BrowserTabSessionRegistry } from "./browser-tab-ownership.js";

export interface BrowserNavigationAndTabsContext {
  assertNavigableUrl: (url: string) => void;
  assertLoopbackWsUrl: (rawWsUrl: string, expectedPort: number) => URL;
  safeUrl: (raw: string) => string;
  safeDiagnosticText: (raw: string) => string;
  ensureBrowser: () => Promise<void>;
  requireActivePort: (context: string) => number;
  getWs: () => WebSocket | null;
  getBrowser: () => LaunchedBrowser | null;
  getAttachedPort: () => number | null;
  getBrowserWsUrl: () => string | null;
  getActiveTargetId: () => string | null;
  getCloseGeneration: () => number;
  resetActiveSessionOnClose: (reason: string) => void;
  on: (event: string, listener: CdpEventListener) => () => void;
  send: CdpSendFn;
  sendRaw: CdpSendFn;
  targets: (port: number) => Promise<BrowserTargetInfo[]>;
  connectTarget: (target: BrowserTargetInfo, port: number) => Promise<void>;
  discoverBrowserWsUrl: (port: number) => Promise<string | null>;
  createTargetViaBrowserWs: (wsUrl: string, url: string) => Promise<string>;
  navigate: (params: BrowserNavigateParams) => Promise<BrowserNavigateResult>;
  recordStep: (step: BrowserStep) => void;
  tabRegistry?: BrowserTabSessionRegistry;
  clearActiveTarget?: () => void;
}

export async function executeBrowserNavigate(
  params: BrowserNavigateParams,
  ctx: BrowserNavigationAndTabsContext
): Promise<BrowserNavigateResult> {
  ctx.assertNavigableUrl(params.url);
  await ctx.ensureBrowser();
  const timeoutMs = params.timeoutMs || 30000;
  const deadline = Date.now() + timeoutMs;
  const activeWs = ctx.getWs();
  const safeTargetUrl = ctx.safeUrl(params.url);

  const readPageInfo = async (): Promise<BrowserNavigateResult> => {
    try {
      const remainingMs = Math.min(5_000, Math.max(500, deadline - Date.now()));
      const evalRes = await ctx.send(
        "Runtime.evaluate",
        {
          expression: "({ title: document.title, url: location.href })",
          returnByValue: true
        },
        remainingMs
      );
      const val = asCdpRecord(evalRes?.result?.value);
      return {
        ok: true,
        url: ctx.safeUrl(typeof val.url === "string" ? val.url : params.url),
        title: typeof val.title === "string" ? val.title : ""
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

    const removeListener = ctx.on("Page.loadEventFired", async () => {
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
      const navRes = await ctx.send("Page.navigate", { url: params.url }, timeoutMs);
      if (navRes?.errorText) {
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error(`Navigation failed for ${safeTargetUrl}: ${ctx.safeDiagnosticText(navRes.errorText)}`));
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

  ctx.recordStep({ action: "navigate", url: params.url });
  return navResult;
}

export async function executeBrowserListTabs(
  ctx: BrowserNavigationAndTabsContext
): Promise<{
  mode: "attached" | "headless";
  tabs: BrowserTabInfo[];
}> {
  const gen = ctx.getCloseGeneration();
  if (ctx.getAttachedPort() === null && !ctx.getBrowser()) await ctx.ensureBrowser();
  if (ctx.getCloseGeneration() !== gen) {
    throw new Error("Browser session closed during listTabs");
  }
  const port = ctx.requireActivePort("listTabs");
  const tabs = await ctx.targets(port);
  if (ctx.getCloseGeneration() !== gen) {
    ctx.resetActiveSessionOnClose("Browser session closed during listTabs");
    throw new Error("Browser session closed during listTabs");
  }
  const activeTargetId = ctx.getActiveTargetId();
  return {
    mode: ctx.getAttachedPort() !== null ? "attached" : "headless",
    tabs: tabs.map(t => {
      const ownerId = ctx.tabRegistry?.getOwner(t.id);
      const popup = ctx.tabRegistry?.getPopup(t.id);
      return {
        id: t.id,
        title: t.title,
        url: ctx.safeUrl(t.url),
        selected: t.id === activeTargetId,
        ...(ownerId ? { ownerId } : {}),
        ...(popup ? { isPopup: true, ...(popup.openerId ? { openerId: popup.openerId } : {}) } : {})
      };
    })
  };
}

export async function executeBrowserSelectTab(
  targetId: string,
  ctx: BrowserNavigationAndTabsContext,
  options?: { ownerId?: string; force?: boolean }
): Promise<{ ok: boolean; targetId: string; url: string; ownerId?: string }> {
  const gen = ctx.getCloseGeneration();
  if (ctx.getAttachedPort() === null && !ctx.getBrowser()) {
    throw new Error("Connect to Chrome or navigate first");
  }
  ctx.tabRegistry?.assertTabAccess(targetId, options?.ownerId, options?.force);
  const port = ctx.requireActivePort("selectTab");
  const target = (await ctx.targets(port)).find(t => t.id === targetId);
  if (ctx.getCloseGeneration() !== gen) {
    ctx.resetActiveSessionOnClose("Browser session closed during selectTab");
    throw new Error("Browser session closed during tab selection");
  }
  if (!target) {
    ctx.tabRegistry?.markTabClosed(targetId);
    throw new Error(`[tab-closed] Requested tab not found: ${targetId}`);
  }
  ctx.tabRegistry?.claimTab(targetId, options?.ownerId, options?.force);
  await ctx.connectTarget(target, port);
  if (ctx.getCloseGeneration() !== gen) {
    ctx.resetActiveSessionOnClose("Browser session closed during selectTab");
    throw new Error("Browser session closed during tab selection");
  }
  const ownerId = ctx.tabRegistry?.getOwner(targetId);
  return {
    ok: true,
    targetId,
    url: ctx.safeUrl(target.url),
    ...(ownerId ? { ownerId } : {})
  };
}

export async function executeBrowserCloseTab(
  params: BrowserCloseTabParams,
  ctx: BrowserNavigationAndTabsContext
): Promise<BrowserCloseTabResult> {
  const gen = ctx.getCloseGeneration();
  if (ctx.getAttachedPort() === null && !ctx.getBrowser()) {
    throw new Error("Connect to Chrome or navigate first");
  }
  const targetId = (params.targetId && params.targetId.trim()) || ctx.getActiveTargetId();
  if (!targetId) {
    throw new Error("No targetId provided and no active tab selected");
  }
  ctx.tabRegistry?.assertTabAccess(targetId, params.ownerId, params.force);

  const port = ctx.requireActivePort("closeTab");
  const availableBefore = await ctx.targets(port);
  if (ctx.getCloseGeneration() !== gen) {
    throw new Error("Browser session closed during closeTab");
  }
  const exists = availableBefore.some(t => t.id === targetId);
  if (!exists) {
    ctx.tabRegistry?.markTabClosed(targetId);
    throw new Error(`[tab-closed] Tab ${targetId} is already closed or not found`);
  }

  const wasActive = ctx.getActiveTargetId() === targetId;

  let closed = false;
  const activeWs = ctx.getWs();
  if (ctx.getBrowserWsUrl() && activeWs && activeWs.readyState === WebSocket.OPEN) {
    const res = await ctx.sendRaw("Target.closeTarget", { targetId }, 10_000);
    closed = res?.success !== false;
  } else {
    try {
      const res = await ctx.send("Target.closeTarget", { targetId }, 10_000);
      closed = res?.success !== false;
    } catch {
      const closeRes = await fetch(`http://127.0.0.1:${port}/json/close/${encodeURIComponent(targetId)}`, {
        signal: AbortSignal.timeout(5000)
      }).catch(() => null);
      closed = Boolean(closeRes?.ok);
    }
  }

  if (closed) {
    ctx.tabRegistry?.markTabClosed(targetId);
  }

  let activeTargetId = ctx.getActiveTargetId();
  if (closed && (wasActive || activeTargetId === targetId)) {
    ctx.clearActiveTarget?.();
    activeTargetId = null;
    try {
      const remaining = (await ctx.targets(port)).filter(t => t.id !== targetId);
      if (remaining.length > 0 && ctx.getCloseGeneration() === gen) {
        await ctx.connectTarget(remaining[0], port);
        activeTargetId = remaining[0].id;
      }
    } catch {
      // No remaining page targets or reconnect deferred to next ensureBrowser()
    }
  }

  return {
    ok: closed,
    targetId,
    closed,
    activeTargetId
  };
}

export async function executeBrowserNewTab(
  params: BrowserNewTabParams,
  ctx: BrowserNavigationAndTabsContext
): Promise<BrowserNewTabResult> {
  const targetUrl = typeof params.url === "string" && params.url.trim() ? params.url.trim() : "about:blank";
  ctx.assertNavigableUrl(targetUrl);

  const gen = ctx.getCloseGeneration();
  const abortIfClosed = () => {
    if (ctx.getCloseGeneration() !== gen) {
      ctx.resetActiveSessionOnClose("Browser session closed during newTab");
      throw new Error("Browser session closed during newTab");
    }
  };

  if (ctx.getAttachedPort() === null && !ctx.getBrowser()) {
    await ctx.ensureBrowser();
    abortIfClosed();
  }
  const port = ctx.requireActivePort("newTab");
  const shouldSelect = params.select !== false;
  // When selecting and navigating to a real URL, open about:blank first, attach diagnostics, then navigate cleanly.
  const createUrl = shouldSelect && targetUrl !== "about:blank" ? "about:blank" : targetUrl;

  let targetId: string | null = null;
  const activeWs = ctx.getWs();
  if (ctx.getBrowserWsUrl() && activeWs && activeWs.readyState === WebSocket.OPEN) {
    const created = await ctx.sendRaw("Target.createTarget", { url: createUrl }, 10_000);
    abortIfClosed();
    if (typeof created?.targetId === "string" && created.targetId) {
      targetId = created.targetId;
    }
  } else {
    try {
      const created = await ctx.send("Target.createTarget", { url: createUrl }, 10_000);
      if (typeof created?.targetId === "string" && created.targetId) {
        targetId = created.targetId;
      }
    } catch {
      // Page-level CDP session rejected Target.createTarget; fall back to browser-level WebSocket.
    }
    abortIfClosed();
    if (!targetId) {
      let bws = await ctx.discoverBrowserWsUrl(port);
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
          bws = ctx.assertLoopbackWsUrl(rawBws, port).toString();
        }
      }
      if (!bws) {
        throw new Error(`Unable to open new tab via CDP Target.createTarget on port ${port}`);
      }
      targetId = await ctx.createTargetViaBrowserWs(bws, createUrl);
      abortIfClosed();
    }
  }

  if (!targetId) {
    throw new Error("Target.createTarget did not return a targetId");
  }

  ctx.tabRegistry?.markTabOpened(targetId);
  if (params.ownerId) {
    ctx.tabRegistry?.claimTab(targetId, params.ownerId, true);
  }

  if (!shouldSelect) {
    return {
      ok: true,
      targetId,
      url: ctx.safeUrl(targetUrl),
      title: "",
      selected: false,
      ...(params.ownerId ? { ownerId: params.ownerId } : {})
    };
  }

  if (ctx.getBrowserWsUrl()) {
    await ctx.connectTarget(
      { id: targetId, type: "page", title: "", url: createUrl, viaBrowserSession: true },
      port
    );
    abortIfClosed();
  } else {
    const available = await ctx.targets(port);
    abortIfClosed();
    const createdTarget = available.find(t => t.id === targetId);
    if (!createdTarget) {
      throw new Error(`Created tab ${targetId} was not found in Chrome targets`);
    }
    await ctx.connectTarget(createdTarget, port);
    abortIfClosed();
  }

  if (targetUrl !== "about:blank") {
    const nav = await ctx.navigate({ url: targetUrl, timeoutMs: params.timeoutMs });
    abortIfClosed();
    return {
      ok: true,
      targetId,
      url: nav.url,
      title: nav.title,
      selected: true,
      ...(params.ownerId ? { ownerId: params.ownerId } : {})
    };
  }

  return {
    ok: true,
    targetId,
    url: "about:blank",
    title: "",
    selected: true,
    ...(params.ownerId ? { ownerId: params.ownerId } : {})
  };
}

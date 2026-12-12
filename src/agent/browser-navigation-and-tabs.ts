import WebSocket from "ws";
import type {
  BrowserNavigateParams,
  BrowserNavigateResult,
  BrowserNewTabParams,
  BrowserNewTabResult,
  BrowserStep
} from "../shared/browser-types.js";
import type { LaunchedBrowser } from "./browser-launcher.js";
import type { BrowserTargetInfo } from "./browser-chrome-discovery.js";
import { asCdpRecord, type CdpEventListener, type CdpSendFn } from "./browser-cdp-types.js";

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
  tabs: Array<{ id: string; title: string; url: string; selected: boolean }>;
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
    tabs: tabs.map(t => ({
      id: t.id,
      title: t.title,
      url: ctx.safeUrl(t.url),
      selected: t.id === activeTargetId
    }))
  };
}

export async function executeBrowserSelectTab(
  targetId: string,
  ctx: BrowserNavigationAndTabsContext
): Promise<{ ok: boolean; targetId: string; url: string }> {
  const gen = ctx.getCloseGeneration();
  if (ctx.getAttachedPort() === null && !ctx.getBrowser()) {
    throw new Error("Connect to Chrome or navigate first");
  }
  const port = ctx.requireActivePort("selectTab");
  const target = (await ctx.targets(port)).find(t => t.id === targetId);
  if (ctx.getCloseGeneration() !== gen) {
    ctx.resetActiveSessionOnClose("Browser session closed during selectTab");
    throw new Error("Browser session closed during tab selection");
  }
  if (!target) throw new Error("Requested tab not found");
  await ctx.connectTarget(target, port);
  if (ctx.getCloseGeneration() !== gen) {
    ctx.resetActiveSessionOnClose("Browser session closed during selectTab");
    throw new Error("Browser session closed during tab selection");
  }
  return { ok: true, targetId, url: ctx.safeUrl(target.url) };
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

  if (!shouldSelect) {
    return {
      ok: true,
      targetId,
      url: ctx.safeUrl(targetUrl),
      title: "",
      selected: false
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
}

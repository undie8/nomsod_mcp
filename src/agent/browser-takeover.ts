import type {
  BrowserNavigateParams,
  BrowserNavigateResult,
  BrowserTakeoverParams,
  BrowserTakeoverResult
} from "../shared/browser-types.js";
import type { BrowserTargetInfo } from "./browser-chrome-discovery.js";
import { IN_PAGE_FINDER_JS, normalizeTargetSpec } from "./browser-dom-helpers.js";
import { resolveBrowserSelector } from "./browser-helpers.js";
import type { LaunchedBrowser } from "./browser-launcher.js";
import { assertProfileEnvironmentAllowed } from "./browser-profiles.js";
import { asCdpRecord, type CdpSendFn } from "./browser-cdp-types.js";

export interface BrowserTakeoverState {
  active: boolean;
  startedAt: string;
  reason?: string;
  previousHeadless: boolean;
  previousProfile: string | null;
  startUrl: string;
}

export interface BrowserTakeoverContext {
  assertNavigableUrl(url: string): void;
  safeUrl(raw: string): string;
  getHeadlessMode(): boolean;
  getActiveProfileName(): string | null;
  getAttachedPort(): number | null;
  getBrowser(): LaunchedBrowser | null;
  getCloseGeneration(): number;
  getActiveTargetId(): string | null;
  getTakeoverState(): BrowserTakeoverState | null;
  setTakeoverState(state: BrowserTakeoverState | null): void;
  hasReadyPageSession(): boolean;
  readCurrentUrlAndTitle(): Promise<{ rawUrl: string; safeUrl: string; title: string }>;
  resolveNavigableCarryoverUrl(rawUrl?: string | null): string;
  send: CdpSendFn;
  navigate(params: BrowserNavigateParams): Promise<BrowserNavigateResult>;
  close(): Promise<unknown>;
  launchAndConnectManagedBrowser(options: {
    headless: boolean;
    profileName: string | null;
    url?: string;
    cookiesToRestore?: Array<Record<string, unknown>>;
  }): Promise<{ url: string; title: string }>;
  requireActivePort(context: string): number;
  targets(port: number): Promise<BrowserTargetInfo[]>;
  connectTarget(target: BrowserTargetInfo, port: number): Promise<void>;
}

export async function executeBrowserTakeover(
  params: BrowserTakeoverParams,
  ctx: BrowserTakeoverContext
): Promise<BrowserTakeoverResult> {
  switch (params.action) {
    case "start": {
      assertProfileEnvironmentAllowed({ headed: true });
      if (params.url && params.url !== "about:blank") {
        ctx.assertNavigableUrl(params.url);
      }

      let cookiesToCarry: Array<Record<string, unknown>> = [];
      let currentRawUrl = params.url || "about:blank";
      const previousHeadless = ctx.getHeadlessMode();
      const previousProfile = ctx.getActiveProfileName();

      if (ctx.hasReadyPageSession()) {
        const info = await ctx.readCurrentUrlAndTitle();
        if (!params.url && info.rawUrl && info.rawUrl !== "about:blank") {
          currentRawUrl = ctx.resolveNavigableCarryoverUrl(info.rawUrl);
        }
        if (ctx.getAttachedPort() === null && ctx.getHeadlessMode()) {
          try {
            const ck = await ctx.send("Network.getAllCookies", {}, 5000);
            if (Array.isArray(ck?.cookies)) {
              cookiesToCarry = ck.cookies;
            }
          } catch {}
        }
      }

      let finalUrl = ctx.safeUrl(currentRawUrl);

      if (ctx.getAttachedPort() !== null || (ctx.getBrowser() && !ctx.getHeadlessMode())) {
        if (params.url && params.url !== "about:blank") {
          const nav = await ctx.navigate({ url: params.url });
          finalUrl = nav.url;
        } else {
          const info = await ctx.readCurrentUrlAndTitle();
          finalUrl = info.safeUrl;
        }
        await ctx.send("Page.bringToFront").catch(() => {});
      } else {
        await ctx.close();
        const opened = await ctx.launchAndConnectManagedBrowser({
          headless: false,
          profileName: previousProfile,
          url: currentRawUrl,
          cookiesToRestore: cookiesToCarry
        });
        finalUrl = opened.url;
      }

      ctx.setTakeoverState({
        active: true,
        startedAt: new Date().toISOString(),
        reason: params.reason,
        previousHeadless,
        previousProfile,
        startUrl: finalUrl
      });

      return {
        ok: true,
        status: "takeover_active",
        profile: ctx.getActiveProfileName(),
        headless: false,
        url: finalUrl,
        message: params.reason
          ? `Headed browser is open for manual user action (${params.reason}). Call browser_takeover(action='wait') or browser_takeover(action='finish') when ready.`
          : "Headed browser is open for manual user action. Call browser_takeover(action='wait') or browser_takeover(action='finish') when ready."
      };
    }

    case "wait": {
      if (!ctx.getBrowser() && ctx.getAttachedPort() === null) {
        throw new Error("No active browser session for takeover wait. Call browser_takeover(action='start') first.");
      }
      const gen = ctx.getCloseGeneration();
      const isManaged = ctx.getAttachedPort() === null;
      const assertTakeoverSessionAlive = () => {
        if (ctx.getCloseGeneration() !== gen) {
          throw new Error("Browser session was closed during takeover wait.");
        }
        const b = ctx.getBrowser();
        if (isManaged && (!b || b.process.exitCode !== null)) {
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
      const startUrl = ctx.getTakeoverState()?.startUrl || "";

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
      const port = ctx.requireActivePort("takeover wait");

      while (Date.now() - started < timeoutMs) {
        assertTakeoverSessionAlive();
        if (!ctx.hasReadyPageSession()) {
          try {
            const available = await ctx.targets(port);
            assertTakeoverSessionAlive();
            const survivor = available.find(t => t.id === ctx.getActiveTargetId()) || available[0];
            if (survivor) {
              await ctx.connectTarget(survivor, port);
              assertTakeoverSessionAlive();
            }
          } catch {
            assertTakeoverSessionAlive();
          }
        }

        if (ctx.hasReadyPageSession()) {
          try {
            const res = await ctx.send("Runtime.evaluate", { expression: checkExpr, returnByValue: true }, 4000);
            assertTakeoverSessionAlive();
            const rawVal = res?.result?.value;
            if (rawVal && typeof rawVal === "object") {
              const val = asCdpRecord(rawVal);
              lastSafeUrl = ctx.safeUrl(typeof val.url === "string" ? val.url : "");
              const matched = hasExplicitCondition
                ? val.matched === true
                : Boolean(lastSafeUrl && startUrl && lastSafeUrl !== startUrl);
              if (matched) {
                return {
                  ok: true,
                  status: "completed",
                  profile: ctx.getActiveProfileName(),
                  headless: ctx.getHeadlessMode(),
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
        profile: ctx.getActiveProfileName(),
        headless: ctx.getHeadlessMode(),
        url: lastSafeUrl,
        elapsedMs: Date.now() - started,
        message: "Still waiting for user action. Call browser_takeover(action='wait') again or browser_takeover(action='finish') once done."
      };
    }

    case "finish": {
      const prevProfile = ctx.getTakeoverState()?.previousProfile ?? ctx.getActiveProfileName();
      ctx.setTakeoverState(null);

      if (!ctx.getBrowser() && ctx.getAttachedPort() === null) {
        return {
          ok: true,
          status: "finished",
          profile: null,
          headless: ctx.getHeadlessMode(),
          url: "about:blank"
        };
      }

      const info = await ctx.readCurrentUrlAndTitle();
      if (params.returnToHeadless === true && ctx.getAttachedPort() === null && ctx.getBrowser() && !ctx.getHeadlessMode()) {
        const reopenUrl = ctx.resolveNavigableCarryoverUrl(info.rawUrl);
        let cookiesToCarry: Array<Record<string, unknown>> = [];
        try {
          const ck = await ctx.send("Network.getAllCookies", {}, 5000);
          if (Array.isArray(ck?.cookies)) cookiesToCarry = ck.cookies;
        } catch {}
        await ctx.close();
        const reopened = await ctx.launchAndConnectManagedBrowser({
          headless: true,
          profileName: prevProfile,
          url: reopenUrl,
          cookiesToRestore: cookiesToCarry
        });
        return {
          ok: true,
          status: "finished",
          profile: ctx.getActiveProfileName(),
          headless: true,
          url: reopened.url
        };
      }

      return {
        ok: true,
        status: "finished",
        profile: ctx.getActiveProfileName(),
        headless: ctx.getHeadlessMode(),
        url: info.safeUrl
      };
    }

    default:
      throw new Error(`Unsupported browser_takeover action: ${String((params as { action?: unknown })?.action)}`);
  }
}

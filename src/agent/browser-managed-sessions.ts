import type {
  BrowserNavigateParams,
  BrowserNavigateResult,
  BrowserProfileParams,
  BrowserRecordParams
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
import type { BrowserRecorder } from "./browser-recorder.js";
import type { BrowserTargetInfo } from "./browser-chrome-discovery.js";
import { withExecutionContextRetry } from "./browser-cdp-connection.js";
import { asCdpRecord, type CdpSendFn } from "./browser-cdp-types.js";

export interface ManagedBrowserLaunchOptions {
  headless: boolean;
  profileName?: string | null;
  browser?: "chrome" | "edge" | "chromium" | "any";
  url?: string;
  cookiesToRestore?: Array<Record<string, unknown>>;
}

export interface BrowserManagedSessionContext {
  assertNavigableUrl: (url: string) => void;
  safeUrl: (raw: string) => string;
  getCloseGeneration: () => number;
  getLaunchPromise: () => Promise<void> | null;
  setLaunchPromise: (p: Promise<void> | null) => void;
  getClosePromise: () => Promise<unknown> | null;
  getBrowser: () => LaunchedBrowser | null;
  setBrowser: (b: LaunchedBrowser | null) => void;
  getAttachedPort: () => number | null;
  getHeadlessMode: () => boolean;
  setHeadlessMode: (v: boolean) => void;
  getActiveProfileName: () => string | null;
  setActiveProfileName: (name: string | null) => void;
  getActiveProfileLock: () => ProfileLockHandle | null;
  setActiveProfileLock: (lock: ProfileLockHandle | null) => void;
  isTakeoverActive: () => boolean;
  isRecordingActive: () => boolean;
  hasReadyPageSession: () => boolean;
  close: () => Promise<unknown>;
  targets: (port: number) => Promise<BrowserTargetInfo[]>;
  connectTarget: (target: BrowserTargetInfo, port: number) => Promise<void>;
  send: CdpSendFn;
  navigate: (params: BrowserNavigateParams) => Promise<BrowserNavigateResult>;
  scheduleHeadlessIdleClose: () => void;
  readCurrentUrlAndTitle: () => Promise<{ rawUrl: string; safeUrl: string; title: string }>;
  launchAndConnectManagedBrowser: (options: ManagedBrowserLaunchOptions) => Promise<{ url: string; title: string }>;
}

export async function readCurrentUrlAndTitleHelper(
  ctx: Pick<BrowserManagedSessionContext, "send" | "safeUrl">
): Promise<{ rawUrl: string; safeUrl: string; title: string }> {
  try {
    const res = await withExecutionContextRetry(() =>
      ctx.send(
        "Runtime.evaluate",
        {
          expression: "({ url: location.href, title: document.title })",
          returnByValue: true
        },
        5000
      )
    );
    const val = asCdpRecord(res?.result?.value);
    const rawUrl = typeof val.url === "string" ? val.url : "about:blank";
    return {
      rawUrl,
      safeUrl: ctx.safeUrl(rawUrl),
      title: typeof val.title === "string" ? val.title : ""
    };
  } catch {
    return { rawUrl: "about:blank", safeUrl: "about:blank", title: "" };
  }
}

export function resolveNavigableCarryoverUrlHelper(
  rawUrl: string | null | undefined,
  assertNavigableUrl: (url: string) => void
): string {
  const candidate = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!candidate || candidate.toLowerCase() === "about:blank") {
    return "about:blank";
  }
  try {
    assertNavigableUrl(candidate);
    return candidate;
  } catch {
    return "about:blank";
  }
}

export async function launchAndConnectManagedBrowserHelper(
  options: ManagedBrowserLaunchOptions,
  ctx: BrowserManagedSessionContext
): Promise<{ url: string; title: string }> {
  assertProfileEnvironmentAllowed({ headed: !options.headless });
  if (options.url && options.url !== "about:blank") {
    ctx.assertNavigableUrl(options.url);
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
    throw new Error("Browser session closed during launch");
  }

  let result!: { url: string; title: string };
  const task = (async () => {
    if (ctx.getBrowser() || ctx.getAttachedPort() !== null) {
      await ctx.close();
    }
    const gen = ctx.getCloseGeneration();
    let lock: ProfileLockHandle | null = null;
    let launched: LaunchedBrowser | null = null;
    let handedOff = false;

    const assertStillCurrent = () => {
      if (ctx.getCloseGeneration() !== gen) {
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

      ctx.setBrowser(launched);
      ctx.setHeadlessMode(options.headless);
      ctx.setActiveProfileName(lock?.profileName ?? null);
      ctx.setActiveProfileLock(lock);
      handedOff = true;
      if (lock) {
        await lock.update({ browserPid: launched.pid, port: launched.port, headless: options.headless });
        assertStillCurrent();
      }

      const available = await ctx.targets(launched.port);
      assertStillCurrent();
      const target = available[0];
      if (!target) {
        throw new Error("No Chrome page found in launched browser");
      }
      await ctx.connectTarget(target, launched.port);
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
          await ctx.send("Network.setCookies", { cookies: sanitizedCookies }).catch(() => {});
          assertStillCurrent();
        }
      }

      if (options.url && options.url !== "about:blank") {
        if (!ctx.hasReadyPageSession()) {
          throw new Error("Browser session closed during launch");
        }
        const nav = await ctx.navigate({ url: options.url });
        assertStillCurrent();
        if (!options.headless) {
          await ctx.send("Page.bringToFront").catch(() => {});
          assertStillCurrent();
        }
        ctx.scheduleHeadlessIdleClose();
        result = { url: nav.url, title: nav.title };
        return;
      }

      if (!options.headless) {
        await ctx.send("Page.bringToFront").catch(() => {});
        assertStillCurrent();
      }
      ctx.scheduleHeadlessIdleClose();
      const info = await ctx.readCurrentUrlAndTitle();
      assertStillCurrent();
      result = { url: info.safeUrl, title: info.title };
    } catch (err) {
      if (!handedOff) {
        if (launched && ctx.getBrowser() !== launched) {
          await launched.close().catch(() => {});
        }
        if (lock && ctx.getActiveProfileLock() !== lock) {
          await lock.release().catch(() => {});
        }
      }
      if (ctx.getCloseGeneration() === gen) {
        await ctx.close().catch(() => {});
      }
      throw err;
    }
  })();

  ctx.setLaunchPromise(task);
  try {
    await task;
    return result;
  } finally {
    if (ctx.getLaunchPromise() === task) {
      ctx.setLaunchPromise(null);
    }
  }
}

export async function executeBrowserProfile(
  params: BrowserProfileParams,
  ctx: BrowserManagedSessionContext
): Promise<Record<string, unknown>> {
  switch (params.action) {
    case "list": {
      const activeProfile = ctx.getActiveProfileName();
      const profiles = await listBrowserProfiles(activeProfile);
      return {
        ok: true,
        action: "list",
        activeProfile,
        profiles
      };
    }
    case "status": {
      const headlessMode = ctx.getHeadlessMode();
      return {
        ok: true,
        action: "status",
        activeProfile: ctx.getActiveProfileName(),
        mode: ctx.getAttachedPort() !== null ? "attached" : ctx.getBrowser() ? (headlessMode ? "headless" : "headed") : "closed",
        headless: headlessMode,
        takeoverActive: ctx.isTakeoverActive(),
        recording: ctx.isRecordingActive()
      };
    }
    case "delete": {
      if (!params.profile || !params.profile.trim()) {
        throw new Error("profile name is required for action='delete'");
      }
      const res = await deleteBrowserProfile(params.profile, ctx.getActiveProfileName());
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
        ctx.assertNavigableUrl(params.url);
      }
      await ctx.close();
      const opened = await ctx.launchAndConnectManagedBrowser({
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
      throw new Error(`Unsupported browser_profile action: ${String((params as { action?: unknown })?.action)}`);
  }
}

export function executeBrowserRecord(
  params: BrowserRecordParams,
  recorder: BrowserRecorder
): Record<string, unknown> {
  switch (params.action) {
    case "start":
      return { ...recorder.start({ redactAllInputs: params.redactAllInputs }), action: "start" };
    case "stop":
      return { ...recorder.stop(), action: "stop" };
    case "status":
      return { ...recorder.status(), action: "status" };
    case "clear":
      return { ...recorder.clear(), action: "clear" };
    case "export":
      return params.format === "skill_md"
        ? { ...recorder.exportSkillMd(params.skillName, { includeHttpSteps: params.includeHttpSteps }), action: "export" }
        : { ...recorder.exportStepsJson({ includeHttpSteps: params.includeHttpSteps }), action: "export" };
    default:
      throw new Error(`Unsupported browser_record action: ${String((params as { action?: unknown })?.action)}`);
  }
}

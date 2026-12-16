import type {
  BrowserDialogInfo,
  BrowserDialogParams,
  BrowserDialogResult,
  BrowserWebVitals
} from "../shared/browser-types.js";
import { buildAuditExpression } from "./browser-cdp-scripts.js";
import { withExecutionContextRetry } from "./browser-cdp-connection.js";
import type { CdpSendFn } from "./browser-cdp-types.js";
import type { BrowserTargetInfo } from "./browser-chrome-discovery.js";
import { launchBrowser, type LaunchedBrowser } from "./browser-launcher.js";

export interface BrowserAuditResult {
  url: string;
  viewport: { width: number; height: number; documentWidth: number };
  horizontalOverflow: boolean;
  missingImageAlt: number;
  unlabeledInputs: number;
  unlabeledButtons: number;
  navigationTiming: Record<string, number> | null;
  webVitals?: BrowserWebVitals;
}

export interface BrowserEnsureContext {
  hasReadyPageSession: () => boolean;
  touchHeadlessActivity: () => void;
  clearIdleTimer: () => void;
  scheduleHeadlessIdleClose: () => void;
  getAttachedPort: () => number | null;
  getActiveTargetId: () => string | null;
  getBrowser: () => LaunchedBrowser | null;
  setBrowser: (b: LaunchedBrowser | null) => void;
  setHeadlessMode: (headless: boolean) => void;
  getCloseGeneration: () => number;
  targets: (port: number) => Promise<BrowserTargetInfo[]>;
  connectTarget: (target: BrowserTargetInfo, port: number) => Promise<void>;
  close: () => Promise<unknown>;
}

export async function ensureBrowserInternalHelper(ctx: BrowserEnsureContext): Promise<void> {
  if (ctx.hasReadyPageSession()) {
    ctx.touchHeadlessActivity();
    return;
  }
  const attachedPort = ctx.getAttachedPort();
  if (attachedPort !== null) {
    ctx.clearIdleTimer();
    const available = await ctx.targets(attachedPort);
    const activeTargetId = ctx.getActiveTargetId();
    const target = available.find(t => t.id === activeTargetId) || available[0];
    if (!target) throw new Error("Attached Chrome has no accessible page; reconnect or select a tab");
    await ctx.connectTarget(target, attachedPort);
    return;
  }
  const existingBrowser = ctx.getBrowser();
  if (existingBrowser && existingBrowser.process.exitCode === null) {
    const reattachGen = ctx.getCloseGeneration();
    try {
      const available = await ctx.targets(existingBrowser.port);
      if (ctx.getCloseGeneration() !== reattachGen) {
        throw new Error("Browser session closed during reattach");
      }
      const activeTargetId = ctx.getActiveTargetId();
      const survivor = available.find(t => t.id === activeTargetId) || available[0];
      const currentBrowser = ctx.getBrowser();
      if (survivor && currentBrowser) {
        await ctx.connectTarget(survivor, currentBrowser.port);
        if (ctx.getCloseGeneration() !== reattachGen) {
          throw new Error("Browser session closed during reattach");
        }
        ctx.touchHeadlessActivity();
        return;
      }
    } catch (err) {
      if (ctx.getCloseGeneration() !== reattachGen) {
        throw err;
      }
      // Surviving managed browser could not be reattached; fall back to close & relaunch.
    }
  }
  if (ctx.getBrowser()) await ctx.close();
  const launchGen = ctx.getCloseGeneration();
  const launched = await launchBrowser({ headless: true });
  if (ctx.getCloseGeneration() !== launchGen) {
    await launched.close().catch(() => {});
    throw new Error("Browser session closed during launch");
  }
  ctx.setBrowser(launched);
  ctx.setHeadlessMode(true);
  try {
    const available = await ctx.targets(launched.port);
    if (ctx.getCloseGeneration() !== launchGen) {
      throw new Error("Browser session closed during launch");
    }
    const target = available[0];
    if (!target) throw new Error("No Chrome page found in headless browser");
    await ctx.connectTarget(target, launched.port);
    if (ctx.getCloseGeneration() !== launchGen) {
      throw new Error("Browser session closed during launch");
    }
    ctx.scheduleHeadlessIdleClose();
  } catch (err) {
    if (ctx.getCloseGeneration() === launchGen) {
      await ctx.close().catch(() => {});
    }
    throw err;
  }
}

export async function executeBrowserAudit(
  ensureBrowser: () => Promise<void>,
  send: CdpSendFn
): Promise<BrowserAuditResult> {
  await ensureBrowser();
  const expression = buildAuditExpression();
  const result = await withExecutionContextRetry(() =>
    send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
  );
  if (result?.exceptionDetails) throw new Error("Browser audit failed");
  return result.result?.value as BrowserAuditResult;
}

export async function executeBrowserDialog(
  params: BrowserDialogParams,
  ctx: {
    ensureBrowser: () => Promise<void>;
    getActiveDialog: () => BrowserDialogInfo | null;
    setActiveDialog: (dialog: BrowserDialogInfo | null) => void;
    send: CdpSendFn;
  }
): Promise<BrowserDialogResult> {
  await ctx.ensureBrowser();
  const action = params.action;
  const activeDialog = ctx.getActiveDialog();
  if (action === "inspect") {
    return {
      ok: true,
      action,
      present: activeDialog !== null,
      dialog: activeDialog
    };
  }
  if (!activeDialog) {
    return {
      ok: false,
      action,
      present: false,
      dialog: null
    };
  }
  const current = activeDialog;
  await ctx.send("Page.handleJavaScriptDialog", {
    accept: action === "accept",
    ...(action === "accept" && typeof params.promptText === "string"
      ? { promptText: params.promptText }
      : {})
  });
  ctx.setActiveDialog(null);
  return {
    ok: true,
    action,
    present: true,
    dialog: current
  };
}

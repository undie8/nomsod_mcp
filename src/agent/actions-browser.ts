import { browserManager } from "./browser-manager.js";
import { requiredString } from "./system-info-helper.js";

export type BrowserActionManager = Pick<
  typeof browserManager,
  | "connect"
  | "listTabs"
  | "selectTab"
  | "newTab"
  | "hover"
  | "keypress"
  | "resize"
  | "waitFor"
  | "consoleMessages"
  | "networkMessages"
  | "audit"
  | "navigate"
  | "click"
  | "type"
  | "snapshot"
  | "screenshot"
  | "close"
  | "dialog"
  | "uploadFiles"
  | "runSteps"
  | "profile"
  | "takeover"
  | "record"
>;

export async function executeBrowserAction(
  method: string,
  params: Record<string, unknown>,
  manager: BrowserActionManager = browserManager
): Promise<unknown> {
  switch (method) {
    case "browser.connect": {
      const port = typeof params.port === "number" ? params.port : 0;
      const urlContains = typeof params.urlContains === "string" ? params.urlContains : undefined;
      return manager.connect({ port, urlContains });
    }
    case "browser.tabs":
      return manager.listTabs();
    case "browser.select_tab":
      return manager.selectTab(requiredString(params, "targetId"));
    case "browser.new_tab":
      return manager.newTab({
        url: typeof params.url === "string" ? params.url : undefined,
        select: typeof params.select === "boolean" ? params.select : undefined,
        timeoutMs: typeof params.timeoutMs === "number" ? params.timeoutMs : undefined
      });
    case "browser.hover":
      return manager.hover({
        selector: typeof params.selector === "string" ? params.selector : undefined,
        target: params.target && typeof params.target === "object" ? (params.target as any) : undefined
      });
    case "browser.keypress": {
      const key = requiredString(params, "key");
      const modifiers = Array.isArray(params.modifiers)
        ? params.modifiers.filter((x): x is "Alt" | "Control" | "Meta" | "Shift" =>
            x === "Alt" || x === "Control" || x === "Meta" || x === "Shift")
        : [];
      return manager.keypress({ key, modifiers });
    }
    case "browser.resize":
      return manager.resize({
        width: typeof params.width === "number" ? params.width : 0,
        height: typeof params.height === "number" ? params.height : 0,
        mobile: params.mobile === true,
        deviceScaleFactor: typeof params.deviceScaleFactor === "number" ? params.deviceScaleFactor : 1
      });
    case "browser.wait":
      return manager.waitFor({
        selector: typeof params.selector === "string" ? params.selector : undefined,
        target: params.target && typeof params.target === "object" ? (params.target as any) : undefined,
        text: typeof params.text === "string" ? params.text : undefined,
        textGone: typeof params.textGone === "string" ? params.textGone : undefined,
        urlContains: typeof params.urlContains === "string" ? params.urlContains : undefined,
        hidden: params.hidden === true,
        timeoutMs: typeof params.timeoutMs === "number" ? params.timeoutMs : undefined,
        visible: params.visible === true,
        networkIdleMs: typeof params.networkIdleMs === "number" ? params.networkIdleMs : undefined
      });
    case "browser.console":
      return manager.consoleMessages({
        errorsOnly: params.errorsOnly === true,
        limit: typeof params.limit === "number" ? params.limit : undefined
      });
    case "browser.network":
      return manager.networkMessages({
        failuresOnly: params.failuresOnly === true,
        limit: typeof params.limit === "number" ? params.limit : undefined,
        includeBodies: params.includeBodies === true,
        maxBodyBytes: typeof params.maxBodyBytes === "number" ? params.maxBodyBytes : undefined
      });
    case "browser.audit":
      return manager.audit();

    case "browser.navigate": {
      const url = requiredString(params, "url");
      const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : undefined;
      return manager.navigate({ url, timeoutMs });
    }

    case "browser.click": {
      const selector = typeof params.selector === "string" ? params.selector : undefined;
      const target = params.target && typeof params.target === "object" ? (params.target as any) : undefined;
      const frame = typeof params.frame === "string" || typeof params.frame === "number" ? params.frame : undefined;
      const x = typeof params.x === "number" ? params.x : undefined;
      const y = typeof params.y === "number" ? params.y : undefined;
      const button = params.button === "right" || params.button === "middle" ? params.button : "left";
      const clickCount = typeof params.clickCount === "number" ? params.clickCount : undefined;
      const synthetic = params.synthetic === true;
      const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : undefined;
      return manager.click({ selector, target, frame, x, y, button, clickCount, synthetic, timeoutMs });
    }

    case "browser.type": {
      const selector = typeof params.selector === "string" ? params.selector : undefined;
      const target = params.target && typeof params.target === "object" ? (params.target as any) : undefined;
      const frame = typeof params.frame === "string" || typeof params.frame === "number" ? params.frame : undefined;
      const text = typeof params.text === "string" ? params.text : "";
      const clearFirst = typeof params.clearFirst === "boolean" ? params.clearFirst : true;
      const pressEnter = params.pressEnter === true;
      const inputMode =
        params.inputMode === "insertText" || params.inputMode === "dom" || params.inputMode === "auto"
          ? params.inputMode
          : "auto";
      return manager.type({ selector, target, frame, text, clearFirst, pressEnter, inputMode });
    }

    case "browser.snapshot": {
      const maxDepth = typeof params.maxDepth === "number" ? params.maxDepth : undefined;
      const selector = typeof params.selector === "string" && params.selector.trim()
        ? params.selector.trim()
        : undefined;
      const frame = typeof params.frame === "string" || typeof params.frame === "number" ? params.frame : undefined;
      const textOnly = typeof params.textOnly === "boolean" ? params.textOnly : undefined;
      const maxChars = typeof params.maxChars === "number" ? params.maxChars : undefined;
      const mode =
        params.mode === "compact" || params.mode === "interactive" || params.mode === "full"
          ? params.mode
          : undefined;
      const diff = params.diff === true;
      const query = typeof params.query === "string" ? params.query : undefined;
      const includeConsole = params.includeConsole === true;
      return manager.snapshot({ maxDepth, selector, frame, textOnly, maxChars, mode, diff, query, includeConsole });
    }

    case "browser.screenshot": {
      const fullPage = typeof params.fullPage === "boolean" ? params.fullPage : false;
      return manager.screenshot({ fullPage });
    }

    case "browser.close": {
      return manager.close();
    }

    case "browser.dialog": {
      const action =
        params.action === "inspect" || params.action === "accept" || params.action === "dismiss"
          ? params.action
          : "inspect";
      const promptText = typeof params.promptText === "string" ? params.promptText : undefined;
      return manager.dialog({ action, promptText });
    }

    case "browser.upload_files": {
      const selector = typeof params.selector === "string" ? params.selector : undefined;
      const target = params.target && typeof params.target === "object" ? (params.target as any) : undefined;
      const triggerSelector = typeof params.triggerSelector === "string" ? params.triggerSelector : undefined;
      const triggerTarget = params.triggerTarget && typeof params.triggerTarget === "object" ? (params.triggerTarget as any) : undefined;
      const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : undefined;
      const files = Array.isArray(params.files)
        ? params.files.filter((f): f is string => typeof f === "string" && f.length > 0)
        : [];
      return manager.uploadFiles({ selector, target, triggerSelector, triggerTarget, files, timeoutMs });
    }

    case "browser.run_steps": {
      const steps = Array.isArray(params.steps) ? (params.steps as any[]) : [];
      const stopOnError = typeof params.stopOnError === "boolean" ? params.stopOnError : true;
      const observe =
        params.observe === "compact" || params.observe === "interactive" || params.observe === "diff"
          ? params.observe
          : "none";
      const observeMaxChars = typeof params.observeMaxChars === "number" ? params.observeMaxChars : undefined;
      return manager.runSteps({ steps, stopOnError, observe, observeMaxChars });
    }

    case "browser.profile": {
      const action =
        params.action === "open" || params.action === "list" || params.action === "status" || params.action === "delete"
          ? params.action
          : "status";
      const browser =
        params.browser === "chrome" || params.browser === "edge" || params.browser === "chromium" || params.browser === "any"
          ? params.browser
          : undefined;
      return manager.profile({
        action,
        profile: typeof params.profile === "string" ? params.profile : undefined,
        headless: typeof params.headless === "boolean" ? params.headless : undefined,
        browser,
        url: typeof params.url === "string" ? params.url : undefined
      });
    }

    case "browser.takeover": {
      const action =
        params.action === "start" || params.action === "wait" || params.action === "finish"
          ? params.action
          : "start";
      return manager.takeover({
        action,
        reason: typeof params.reason === "string" ? params.reason : undefined,
        url: typeof params.url === "string" ? params.url : undefined,
        urlContains: typeof params.urlContains === "string" ? params.urlContains : undefined,
        urlNotContains: typeof params.urlNotContains === "string" ? params.urlNotContains : undefined,
        text: typeof params.text === "string" ? params.text : undefined,
        textGone: typeof params.textGone === "string" ? params.textGone : undefined,
        selector: typeof params.selector === "string" ? params.selector : undefined,
        target: params.target && typeof params.target === "object" ? (params.target as any) : undefined,
        timeoutMs: typeof params.timeoutMs === "number" ? params.timeoutMs : undefined,
        returnToHeadless: params.returnToHeadless === true
      });
    }

    case "browser.record": {
      const action =
        params.action === "start" ||
        params.action === "stop" ||
        params.action === "status" ||
        params.action === "export" ||
        params.action === "clear"
          ? params.action
          : "status";
      const format = params.format === "skill_md" ? "skill_md" : "steps_json";
      return manager.record({
        action,
        format,
        skillName: typeof params.skillName === "string" ? params.skillName : undefined,
        redactAllInputs: params.redactAllInputs === true
      });
    }

    default:
      throw new Error(`Unsupported agent method: ${method}`);
  }
}

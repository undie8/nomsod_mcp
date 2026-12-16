import type {
  BrowserEmulateParams,
  BrowserHighlightParams,
  BrowserKeyModifier,
  BrowserNetworkMockParams,
  BrowserNetworkPreset,
  BrowserRecordedHttpStep,
  BrowserReplayFlowParams,
  BrowserScreencastParams,
  BrowserScreenshotClip,
  BrowserSemanticTarget,
  BrowserStep,
  BrowserWebMcpParams
} from "../shared/browser-types.js";
import { browserManager } from "./browser-manager.js";
import { requiredString } from "./system-info-helper.js";

function asSemanticTarget(value: unknown): BrowserSemanticTarget | undefined {
  return value && typeof value === "object" ? (value as BrowserSemanticTarget) : undefined;
}

export type BrowserActionManager = Pick<
  typeof browserManager,
  | "connect"
  | "listTabs"
  | "selectTab"
  | "newTab"
  | "closeTab"
  | "hover"
  | "keypress"
  | "resize"
  | "waitFor"
  | "consoleMessages"
  | "networkMessages"
  | "networkMock"
  | "emulate"
  | "highlightElement"
  | "screencast"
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
  | "webMcp"
  | "replayFlow"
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
      return manager.selectTab(requiredString(params, "targetId"), {
        ownerId: typeof params.ownerId === "string" ? params.ownerId : undefined,
        force: params.force === true
      });
    case "browser.new_tab":
      return manager.newTab({
        url: typeof params.url === "string" ? params.url : undefined,
        select: typeof params.select === "boolean" ? params.select : undefined,
        timeoutMs: typeof params.timeoutMs === "number" ? params.timeoutMs : undefined,
        ownerId: typeof params.ownerId === "string" ? params.ownerId : undefined
      });
    case "browser.close_tab":
      return manager.closeTab({
        targetId: typeof params.targetId === "string" ? params.targetId : undefined,
        ownerId: typeof params.ownerId === "string" ? params.ownerId : undefined,
        force: params.force === true
      });
    case "browser.hover":
      return manager.hover({
        selector: typeof params.selector === "string" ? params.selector : undefined,
        target: asSemanticTarget(params.target),
        frame: typeof params.frame === "string" || typeof params.frame === "number" ? params.frame : undefined,
        force: params.force === true,
        actionTimeoutMs: typeof params.actionTimeoutMs === "number" ? params.actionTimeoutMs : undefined
      });
    case "browser.keypress": {
      const key = requiredString(params, "key");
      const modifiers = Array.isArray(params.modifiers)
        ? params.modifiers.filter((x): x is BrowserKeyModifier =>
            x === "Alt" || x === "Control" || x === "Meta" || x === "Shift" || x === "Mod" || x === "Primary")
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
        target: asSemanticTarget(params.target),
        frame: typeof params.frame === "string" || typeof params.frame === "number" ? params.frame : undefined,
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
        maxBodyBytes: typeof params.maxBodyBytes === "number" ? params.maxBodyBytes : undefined,
        format: params.format === "har" ? "har" : "json"
      });
    case "browser.network_mock": {
      const action =
        params.action === "add" || params.action === "remove" || params.action === "clear" || params.action === "list"
          ? params.action
          : "list";
      const headers =
        params.headers && typeof params.headers === "object" && !Array.isArray(params.headers)
          ? Object.fromEntries(
              Object.entries(params.headers as Record<string, unknown>).filter(
                (entry): entry is [string, string] => typeof entry[1] === "string"
              )
            )
          : undefined;
      const mockParams: BrowserNetworkMockParams = {
        action,
        id: typeof params.id === "string" ? params.id : undefined,
        urlPattern: typeof params.urlPattern === "string" ? params.urlPattern : undefined,
        method: typeof params.method === "string" ? params.method : undefined,
        status: typeof params.status === "number" ? params.status : undefined,
        headers,
        body: typeof params.body === "string" ? params.body : undefined,
        contentType: typeof params.contentType === "string" ? params.contentType : undefined,
        abortReason: typeof params.abortReason === "string" ? (params.abortReason as BrowserNetworkMockParams["abortReason"]) : undefined
      };
      return manager.networkMock(mockParams);
    }
    case "browser.emulate": {
      const rawGeo = params.geolocation;
      let geolocation: BrowserEmulateParams["geolocation"];
      if (rawGeo === null) {
        geolocation = null;
      } else if (rawGeo && typeof rawGeo === "object" && !Array.isArray(rawGeo)) {
        const g = rawGeo as Record<string, unknown>;
        if (typeof g.latitude === "number" && typeof g.longitude === "number") {
          geolocation = {
            latitude: g.latitude,
            longitude: g.longitude,
            ...(typeof g.accuracy === "number" ? { accuracy: g.accuracy } : {})
          };
        }
      }
      const emulateParams: BrowserEmulateParams = {
        cpuThrottlingRate: typeof params.cpuThrottlingRate === "number" ? params.cpuThrottlingRate : undefined,
        networkPreset: typeof params.networkPreset === "string" ? (params.networkPreset as BrowserNetworkPreset) : undefined,
        offline: typeof params.offline === "boolean" ? params.offline : undefined,
        latencyMs: typeof params.latencyMs === "number" ? params.latencyMs : undefined,
        downloadThroughput: typeof params.downloadThroughput === "number" ? params.downloadThroughput : undefined,
        uploadThroughput: typeof params.uploadThroughput === "number" ? params.uploadThroughput : undefined,
        geolocation,
        timezoneId: typeof params.timezoneId === "string" ? params.timezoneId : undefined
      };
      return manager.emulate(emulateParams);
    }
    case "browser.highlight": {
      const rawColor = params.color && typeof params.color === "object" && !Array.isArray(params.color)
        ? (params.color as Record<string, unknown>)
        : undefined;
      const color =
        rawColor &&
        typeof rawColor.r === "number" &&
        typeof rawColor.g === "number" &&
        typeof rawColor.b === "number"
          ? {
              r: rawColor.r,
              g: rawColor.g,
              b: rawColor.b,
              ...(typeof rawColor.a === "number" ? { a: rawColor.a } : {})
            }
          : undefined;
      const hlParams: BrowserHighlightParams = {
        selector: typeof params.selector === "string" ? params.selector : undefined,
        backendNodeId: typeof params.backendNodeId === "number" ? params.backendNodeId : undefined,
        durationMs: typeof params.durationMs === "number" ? params.durationMs : undefined,
        color
      };
      return manager.highlightElement(hlParams);
    }
    case "browser.screencast": {
      const action =
        params.action === "start" || params.action === "stop" || params.action === "latest" || params.action === "status"
          ? params.action
          : "status";
      const scParams: BrowserScreencastParams = {
        action,
        format: params.format === "png" || params.format === "jpeg" ? params.format : undefined,
        quality: typeof params.quality === "number" ? params.quality : undefined,
        maxWidth: typeof params.maxWidth === "number" ? params.maxWidth : undefined,
        maxHeight: typeof params.maxHeight === "number" ? params.maxHeight : undefined,
        everyNthFrame: typeof params.everyNthFrame === "number" ? params.everyNthFrame : undefined,
        bufferSize: typeof params.bufferSize === "number" ? params.bufferSize : undefined
      };
      return manager.screencast(scParams);
    }
    case "browser.audit":
      return manager.audit();

    case "browser.navigate": {
      const url = requiredString(params, "url");
      const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : undefined;
      return manager.navigate({ url, timeoutMs });
    }

    case "browser.click": {
      const selector = typeof params.selector === "string" ? params.selector : undefined;
      const target = asSemanticTarget(params.target);
      const frame = typeof params.frame === "string" || typeof params.frame === "number" ? params.frame : undefined;
      const x = typeof params.x === "number" ? params.x : undefined;
      const y = typeof params.y === "number" ? params.y : undefined;
      const button = params.button === "right" || params.button === "middle" ? params.button : "left";
      const clickCount = typeof params.clickCount === "number" ? params.clickCount : undefined;
      const synthetic = params.synthetic === true;
      const force = params.force === true;
      const actionTimeoutMs = typeof params.actionTimeoutMs === "number" ? params.actionTimeoutMs : undefined;
      const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : undefined;
      return manager.click({ selector, target, frame, x, y, button, clickCount, synthetic, force, actionTimeoutMs, timeoutMs });
    }

    case "browser.type": {
      const selector = typeof params.selector === "string" ? params.selector : undefined;
      const target = asSemanticTarget(params.target);
      const frame = typeof params.frame === "string" || typeof params.frame === "number" ? params.frame : undefined;
      const text = typeof params.text === "string" ? params.text : "";
      const clearFirst = typeof params.clearFirst === "boolean" ? params.clearFirst : true;
      const pressEnter = params.pressEnter === true;
      const force = params.force === true;
      const actionTimeoutMs = typeof params.actionTimeoutMs === "number" ? params.actionTimeoutMs : undefined;
      const inputMode =
        params.inputMode === "insertText" || params.inputMode === "dom" || params.inputMode === "auto"
          ? params.inputMode
          : "auto";
      return manager.type({ selector, target, frame, text, clearFirst, pressEnter, inputMode, force, actionTimeoutMs });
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
      const contentBoundaries = typeof params.contentBoundaries === "boolean" ? params.contentBoundaries : undefined;
      const modalScope = typeof params.modalScope === "boolean" ? params.modalScope : undefined;
      const useAxTree = typeof params.useAxTree === "boolean" ? params.useAxTree : undefined;
      return manager.snapshot({ maxDepth, selector, frame, textOnly, maxChars, mode, diff, query, includeConsole, contentBoundaries, modalScope, useAxTree });
    }

    case "browser.screenshot": {
      const fullPage = typeof params.fullPage === "boolean" ? params.fullPage : false;
      const format =
        params.format === "jpeg" || params.format === "webp" || params.format === "png"
          ? params.format
          : "png";
      const quality = typeof params.quality === "number" ? params.quality : undefined;
      const clip = params.clip && typeof params.clip === "object"
        ? (params.clip as BrowserScreenshotClip)
        : undefined;
      return manager.screenshot({ fullPage, format, quality, clip });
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
      const target = asSemanticTarget(params.target);
      const frame = typeof params.frame === "string" || typeof params.frame === "number" ? params.frame : undefined;
      const triggerSelector = typeof params.triggerSelector === "string" ? params.triggerSelector : undefined;
      const triggerTarget = asSemanticTarget(params.triggerTarget);
      const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : undefined;
      const files = Array.isArray(params.files)
        ? params.files.filter((f): f is string => typeof f === "string" && f.length > 0)
        : [];
      return manager.uploadFiles({ selector, target, frame, triggerSelector, triggerTarget, files, timeoutMs });
    }

    case "browser.run_steps": {
      const steps = Array.isArray(params.steps) ? (params.steps as BrowserStep[]) : undefined;
      const stopOnError = typeof params.stopOnError === "boolean" ? params.stopOnError : undefined;
      const observe =
        params.observe === "none" ||
        params.observe === "compact" ||
        params.observe === "interactive" ||
        params.observe === "diff"
          ? params.observe
          : undefined;
      const observeMaxChars = typeof params.observeMaxChars === "number" ? params.observeMaxChars : undefined;
      const chunkTimeoutMs = typeof params.chunkTimeoutMs === "number" ? params.chunkTimeoutMs : undefined;
      const continuationToken = typeof params.continuationToken === "string" ? params.continuationToken : undefined;
      const autoJudge = typeof params.autoJudge === "boolean" ? params.autoJudge : undefined;
      return manager.runSteps({ steps, stopOnError, observe, observeMaxChars, chunkTimeoutMs, continuationToken, autoJudge });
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
        target: asSemanticTarget(params.target),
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
        redactAllInputs: params.redactAllInputs === true,
        includeHttpSteps: typeof params.includeHttpSteps === "boolean" ? params.includeHttpSteps : undefined
      });
    }

    case "browser.webmcp": {
      const action = params.action === "invoke" ? "invoke" : "list";
      const webMcpParams: BrowserWebMcpParams = {
        action,
        name: typeof params.name === "string" ? params.name : undefined,
        arguments:
          params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : undefined,
        allowConsequential: params.allowConsequential === true,
        allowCrossOrigin: params.allowCrossOrigin === true,
        timeoutMs: typeof params.timeoutMs === "number" ? params.timeoutMs : undefined
      };
      return manager.webMcp(webMcpParams);
    }

    case "browser.replay_flow": {
      const rawParams =
        params.params && typeof params.params === "object" && !Array.isArray(params.params)
          ? Object.fromEntries(
              Object.entries(params.params as Record<string, unknown>).filter(
                (entry): entry is [string, string | number | boolean] =>
                  typeof entry[1] === "string" || typeof entry[1] === "number" || typeof entry[1] === "boolean"
              )
            )
          : undefined;
      const observe =
        params.observe === "none" ||
        params.observe === "compact" ||
        params.observe === "interactive" ||
        params.observe === "diff"
          ? params.observe
          : undefined;
      const replayParams: BrowserReplayFlowParams = {
        httpSteps: Array.isArray(params.httpSteps) ? (params.httpSteps as BrowserRecordedHttpStep[]) : undefined,
        browserSteps: Array.isArray(params.browserSteps) ? (params.browserSteps as BrowserStep[]) : undefined,
        params: rawParams,
        allowWrite: params.allowWrite === true,
        allowPrivateNetwork: typeof params.allowPrivateNetwork === "boolean" ? params.allowPrivateNetwork : undefined,
        allowInPageFallback: typeof params.allowInPageFallback === "boolean" ? params.allowInPageFallback : undefined,
        timeoutMs: typeof params.timeoutMs === "number" ? params.timeoutMs : undefined,
        observe
      };
      return manager.replayFlow(replayParams);
    }

    default:
      throw new Error(`Unsupported agent method: ${method}`);
  }
}

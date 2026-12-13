import type {
  BrowserClickParams,
  BrowserClickResult,
  BrowserSemanticTarget,
  BrowserStep,
  BrowserTypeParams,
  BrowserTypeResult
} from "../shared/browser-types.js";
import {
  buildHoverPointExpression,
  buildTypeDomExpression,
  buildTypeProbeExpression
} from "./browser-cdp-scripts.js";
import { asCdpRecord, type CdpEventListener, type CdpSendFn } from "./browser-cdp-types.js";
import {
  IN_PAGE_FINDER_JS,
  type normalizeTargetSpec,
  type RefSnapshotMeta
} from "./browser-dom-helpers.js";
import type { ResolvedFrameContext } from "./browser-frame-and-snapshot.js";
import { normalizeBrowserKey } from "./browser-helpers.js";
import type { RecordCaptureContext } from "./browser-recorder.js";

export interface BrowserInputActionsContext {
  ensureBrowser: () => Promise<void>;
  assertNoActiveDialog: () => void;
  send: CdpSendFn;
  on: (method: string, callback: CdpEventListener) => () => void;
  resolveFrameContext: (frame?: string | number) => Promise<ResolvedFrameContext>;
  buildTargetSpecWithHealing: (
    selector?: string,
    target?: BrowserSemanticTarget
  ) => {
    spec: ReturnType<typeof normalizeTargetSpec>;
    fallbackSemantic?: BrowserSemanticTarget;
  };
  getRefMeta: (refId?: string) => RefSnapshotMeta | undefined;
  recordStep: (rawStep: BrowserStep, ctx?: RecordCaptureContext) => void;
  withRecordingSuppressed: <T>(fn: () => Promise<T>) => Promise<T>;
  dispatchTrustedMouseClick?: (
    x: number,
    y: number,
    button: "left" | "right" | "middle",
    clickCount: number
  ) => Promise<void>;
  keypress: (params: {
    key: string;
    modifiers?: Array<"Alt" | "Control" | "Meta" | "Shift">;
  }) => Promise<{ ok: boolean; key: string }>;
}

export async function dispatchTrustedMouseClick(
  x: number,
  y: number,
  button: "left" | "right" | "middle",
  clickCount: number,
  ctx: Pick<BrowserInputActionsContext, "send" | "on">
): Promise<void> {
  const buttonsMap: Record<"left" | "right" | "middle", number> = {
    left: 1,
    right: 2,
    middle: 4
  };
  const clampedClicks = Math.min(Math.max(Math.trunc(clickCount || 1), 1), 3);
  const rx = Math.round(x);
  const ry = Math.round(y);
  await ctx.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: rx,
    y: ry,
    button: "none",
    buttons: 0,
    clickCount: 0
  });
  for (let c = 1; c <= clampedClicks; c++) {
    await ctx.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: rx,
      y: ry,
      button,
      buttons: buttonsMap[button],
      clickCount: c
    });
    const releasePromise = ctx.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: rx,
      y: ry,
      button,
      buttons: 0,
      clickCount: c
    });
    // Clicking a button that synchronously calls alert()/confirm()/prompt() blocks
    // CDP's mouseReleased ACK until the dialog is handled; unblock immediately when a dialog opens.
    let unsubDialog: (() => void) | undefined;
    const dialogOpened = new Promise<void>(resolve => {
      unsubDialog = ctx.on("Page.javascriptDialogOpening", () => resolve());
    });
    releasePromise.catch(() => {});
    try {
      await Promise.race([releasePromise, dialogOpened]);
    } finally {
      unsubDialog?.();
    }
  }
}

export async function executeBrowserClick(
  params: BrowserClickParams,
  ctx: BrowserInputActionsContext
): Promise<BrowserClickResult> {
  await ctx.ensureBrowser();
  ctx.assertNoActiveDialog();
  const button = params.button ?? "left";
  const clickCount = params.clickCount ?? 1;

  const dispatchClick = ctx.dispatchTrustedMouseClick
    ?? ((x: number, y: number, btn: "left" | "right" | "middle", count: number) =>
      dispatchTrustedMouseClick(x, y, btn, count, ctx));

  if (typeof params.x === "number" && typeof params.y === "number" && Number.isFinite(params.x) && Number.isFinite(params.y)) {
    await dispatchClick(params.x, params.y, button, clickCount);
    ctx.recordStep({ action: "clickAt", x: params.x, y: params.y, button, clickCount });
    return {
      ok: true,
      selector: `coords(${Math.round(params.x)},${Math.round(params.y)})`,
      x: Math.round(params.x),
      y: Math.round(params.y),
      trusted: true
    };
  }

  const frameCtx = await ctx.resolveFrameContext(params.frame);
  const { spec, fallbackSemantic } = ctx.buildTargetSpecWithHealing(params.selector, params.target);
  const synthetic = params.synthetic === true || (Boolean(frameCtx.executionContextId) && !frameCtx.offsetResolved);
  const expr = `
      (function() {
        ${IN_PAGE_FINDER_JS}
        const primarySpec = ${JSON.stringify({ cssSelector: spec.cssSelector, semantic: spec.semantic })};
        const fallbackSpec = ${JSON.stringify(fallbackSemantic ? { semantic: fallbackSemantic } : null)};
        let el = __nomsodFindElement(primarySpec);
        let healedRef = false;
        if (!el && fallbackSpec) {
          const healed = __nomsodFindUniqueFallback(fallbackSpec, ${JSON.stringify(spec.rawLabel)});
          if (healed.error) {
            return { success: false, error: healed.error };
          }
          if (healed.el) {
            el = healed.el;
            healedRef = true;
          }
        }
        if (!el) {
          return {
            success: false,
            error: 'Element not found: ' + ${JSON.stringify(spec.rawLabel)} + (${JSON.stringify(spec.isRef)} ? ' (ref may be stale after page update; call browser_snapshot again)' : '')
          };
        }
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const rect = el.getBoundingClientRect();
        const hasBox = rect.width > 0 && rect.height > 0;
        if (${synthetic ? "true" : "false"} || !hasBox) {
          if (typeof el.click === 'function') {
            el.click();
          } else {
            el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
          }
          return { success: true, syntheticUsed: true, healedRef };
        }
        return {
          success: true,
          syntheticUsed: false,
          healedRef,
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2
        };
      })()
    `;

  const res = await ctx.send(
    "Runtime.evaluate",
    {
      expression: expr,
      returnByValue: true,
      ...(frameCtx.executionContextId !== undefined ? { contextId: frameCtx.executionContextId } : {})
    },
    params.timeoutMs || 30000
  );
  const val = asCdpRecord(res?.result?.value);
  if (!val.success) {
    throw new Error(typeof val.error === "string" ? val.error : `Failed to click target: ${spec.rawLabel}`);
  }

  if (!val.syntheticUsed && typeof val.x === "number" && typeof val.y === "number") {
    const clickX = val.x + frameCtx.offsetX;
    const clickY = val.y + frameCtx.offsetY;
    await dispatchClick(clickX, clickY, button, clickCount);
    ctx.recordStep(
      { action: "click", selector: params.selector, target: params.target, ...(params.frame !== undefined ? { frame: params.frame } : {}), button, clickCount },
      { refMeta: ctx.getRefMeta(spec.refId) }
    );
    return {
      ok: true,
      selector: spec.cssSelector ?? spec.rawLabel,
      x: Math.round(clickX),
      y: Math.round(clickY),
      trusted: true,
      ...(val.healedRef ? { healedRef: true } : {})
    };
  }

  ctx.recordStep(
    { action: "click", selector: params.selector, target: params.target, ...(params.frame !== undefined ? { frame: params.frame } : {}), button, clickCount },
    { refMeta: ctx.getRefMeta(spec.refId) }
  );
  return {
    ok: true,
    selector: spec.cssSelector ?? spec.rawLabel,
    trusted: false,
    ...(val.healedRef ? { healedRef: true } : {})
  };
}

export async function executeBrowserType(
  params: BrowserTypeParams,
  ctx: BrowserInputActionsContext
): Promise<BrowserTypeResult> {
  await ctx.ensureBrowser();
  ctx.assertNoActiveDialog();
  const frameCtx = await ctx.resolveFrameContext(params.frame);
  const evalContext = frameCtx.executionContextId !== undefined ? { contextId: frameCtx.executionContextId } : {};
  const { text, clearFirst = true, pressEnter = false, inputMode = "auto" } = params;
  const { spec, fallbackSemantic } = ctx.buildTargetSpecWithHealing(params.selector, params.target);

  // Probe target element to decide between CDP Input.insertText (best for contenteditable / forced insertText)
  // and React-safe native prototype setter (best for controlled <input> / <textarea>).
  const probeExpr = buildTypeProbeExpression({
    spec,
    fallbackSemantic,
    inputMode,
    clearFirst
  });

  const probeRes = await ctx.send("Runtime.evaluate", { expression: probeExpr, returnByValue: true, ...evalContext });
  const probe = asCdpRecord(probeRes?.result?.value);
  if (!probe.found) {
    throw new Error(typeof probe.error === "string" ? probe.error : `Failed to type into target: ${spec.rawLabel}`);
  }

  let finalLength = text.length;
  let resolvedMode: "insertText" | "dom" = "dom";

  if (probe.useInsertText) {
    resolvedMode = "insertText";
    if (text.length > 0) {
      await ctx.send("Input.insertText", { text });
    }
    const lenRes = await ctx.send("Runtime.evaluate", {
      expression: `(() => {
          const el = document.activeElement;
          if (!el) return ${text.length};
          return el.isContentEditable ? (el.textContent || '').length : String(el.value ?? '').length;
        })()`,
      returnByValue: true,
      ...evalContext
    });
    if (typeof lenRes?.result?.value === "number") {
      finalLength = lenRes.result.value;
    }
  } else {
    const expr = buildTypeDomExpression({
      spec,
      fallbackSemantic,
      text,
      clearFirst
    });

    const res = await ctx.send("Runtime.evaluate", { expression: expr, returnByValue: true, ...evalContext });
    const val = asCdpRecord(res?.result?.value);
    if (!val.success) {
      throw new Error(typeof val.error === "string" ? val.error : `Failed to type into target: ${spec.rawLabel}`);
    }
    finalLength = typeof val.length === "number" ? val.length : text.length;
  }

  if (pressEnter) {
    await ctx.withRecordingSuppressed(() => ctx.keypress({ key: "Enter" }));
  }

  ctx.recordStep(
    {
      action: "type",
      selector: params.selector,
      target: params.target,
      ...(params.frame !== undefined ? { frame: params.frame } : {}),
      text,
      clearFirst,
      pressEnter,
      inputMode
    },
    {
      refMeta: ctx.getRefMeta(spec.refId),
      isSensitive: Boolean(probe.isSensitive),
      fieldHint: typeof probe.fieldHint === "string" ? probe.fieldHint : undefined,
      fieldHints: Array.isArray(probe.fieldHints)
        ? probe.fieldHints.filter((v: unknown): v is string => typeof v === "string" && v.trim().length > 0)
        : undefined
    }
  );

  return {
    ok: true,
    selector: spec.cssSelector ?? spec.rawLabel,
    textLength: finalLength,
    inputMode: resolvedMode,
    ...(pressEnter ? { pressedEnter: true } : {})
  };
}

export async function executeBrowserHover(
  rawSelectorOrParams: string | { selector?: string; target?: BrowserSemanticTarget },
  ctx: BrowserInputActionsContext
): Promise<{ ok: boolean; selector: string }> {
  await ctx.ensureBrowser();
  ctx.assertNoActiveDialog();
  const params = typeof rawSelectorOrParams === "string"
    ? { selector: rawSelectorOrParams }
    : rawSelectorOrParams;
  const { spec, fallbackSemantic } = ctx.buildTargetSpecWithHealing(params.selector, params.target);
  const expression = buildHoverPointExpression({ spec, fallbackSemantic });
  const result = await ctx.send("Runtime.evaluate", { expression, returnByValue: true });
  const point = asCdpRecord(result?.result?.value);
  if (typeof point.error === "string" && point.error) {
    throw new Error(point.error);
  }
  if (typeof point.x !== "number" || typeof point.y !== "number") {
    throw new Error("Hover target missing or hidden: " + spec.rawLabel);
  }
  await ctx.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round(point.x), y: Math.round(point.y) });
  ctx.recordStep(
    { action: "hover", selector: params.selector, target: params.target },
    { refMeta: ctx.getRefMeta(spec.refId) }
  );
  return { ok: true, selector: spec.rawLabel };
}

export async function executeBrowserKeypress(
  params: { key: string; modifiers?: Array<"Alt" | "Control" | "Meta" | "Shift"> },
  ctx: Pick<BrowserInputActionsContext, "ensureBrowser" | "send" | "recordStep">
): Promise<{ ok: boolean; key: string }> {
  await ctx.ensureBrowser();
  const keyCodes: Record<string, number> = {
    Enter: 13, Escape: 27, Tab: 9, Backspace: 8, Delete: 46,
    ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Space: 32
  };
  const key = normalizeBrowserKey(params.key);
  if (!Object.hasOwn(keyCodes, key) && !/^[a-zA-Z0-9]$/.test(key)) {
    throw new Error("Unsupported key: " + params.key);
  }
  const mask: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
  const modifiers = (params.modifiers || []).reduce((sum, item) => sum | (mask[item] || 0), 0);
  const windowsVirtualKeyCode = keyCodes[key] ?? key.toUpperCase().charCodeAt(0);
  const args = { key: key === "Space" ? " " : key, modifiers, windowsVirtualKeyCode };
  await ctx.send("Input.dispatchKeyEvent", { type: "keyDown", ...args });
  await ctx.send("Input.dispatchKeyEvent", { type: "keyUp", ...args });
  ctx.recordStep({ action: "keypress", key, modifiers: params.modifiers });
  return { ok: true, key };
}

export async function executeBrowserResize(
  params: { width: number; height: number; mobile?: boolean; deviceScaleFactor?: number },
  ctx: Pick<BrowserInputActionsContext, "ensureBrowser" | "send">
): Promise<{ ok: boolean; width: number; height: number; mobile: boolean }> {
  await ctx.ensureBrowser();
  const { width, height, mobile = false, deviceScaleFactor = 1 } = params;
  if (
    !Number.isInteger(width) || width < 240 || width > 3840 ||
    !Number.isInteger(height) || height < 240 || height > 2160 ||
    !Number.isFinite(deviceScaleFactor) || deviceScaleFactor < 0.5 || deviceScaleFactor > 4
  ) {
    throw new Error("Invalid viewport size or device scale factor");
  }
  await ctx.send("Emulation.setDeviceMetricsOverride", { width, height, mobile, deviceScaleFactor });
  return { ok: true, width, height, mobile };
}

import type {
  BrowserClickParams,
  BrowserClickResult,
  BrowserDragParams,
  BrowserDragResult,
  BrowserKeyModifier,
  BrowserSemanticTarget,
  BrowserStep,
  BrowserTypeParams,
  BrowserTypeResult
} from "../shared/browser-types.js";
import {
  buildClickProbeExpression,
  buildHoverPointExpression,
  buildTypeDomExpression,
  buildTypeProbeExpression
} from "./browser-cdp-scripts.js";
import { withExecutionContextRetry } from "./browser-cdp-connection.js";
import { asCdpRecord, type CdpEventListener, type CdpSendFn } from "./browser-cdp-types.js";
import {
  AX_CLICK_PROBE_FN,
  AX_HOVER_PROBE_FN,
  AX_TYPE_DOM_FN,
  AX_TYPE_PROBE_FN,
  resolveBackendNodeForInteraction
} from "./browser-axtree.js";
import {
  type normalizeTargetSpec,
  type RefSnapshotMeta
} from "./browser-dom-helpers.js";
import type { ResolvedFrameContext } from "./browser-frame-and-snapshot.js";
import { normalizeBrowserKey, resolveBrowserModifier } from "./browser-helpers.js";
import type { RecordCaptureContext } from "./browser-recorder.js";

const DEFAULT_ACTIONABILITY_TIMEOUT_MS = 1200;
const ACTIONABILITY_POLL_INTERVAL_MS = 100;
const STABILITY_POLL_INTERVAL_MS = 40;

interface BoundingRectSnapshot {
  x: number;
  y: number;
  width: number;
  height: number;
}

function extractRectSnapshot(raw: unknown): BoundingRectSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.x === "number" &&
    typeof r.y === "number" &&
    typeof r.width === "number" &&
    typeof r.height === "number"
  ) {
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  }
  return null;
}

function rectsMatchWithin1Px(a: BoundingRectSnapshot, b: BoundingRectSnapshot): boolean {
  return (
    Math.abs(a.x - b.x) < 1 &&
    Math.abs(a.y - b.y) < 1 &&
    Math.abs(a.width - b.width) < 1 &&
    Math.abs(a.height - b.height) < 1
  );
}

function resolveActionTimeoutMs(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_ACTIONABILITY_TIMEOUT_MS;
  }
  return Math.min(Math.max(Math.trunc(raw), 0), 15_000);
}

async function pollActionable<T>(
  timeoutMs: number,
  probe: () => Promise<
    | { done: true; value: T; rect?: BoundingRectSnapshot | null }
    | { done: false; retryable: boolean; error: string }
  >,
  opts?: { requireStableRect?: boolean }
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  const checkStability = Boolean(opts?.requireStableRect) && timeoutMs > 0;
  let lastRect: BoundingRectSnapshot | null = null;

  for (;;) {
    const outcome = await probe();
    if (outcome.done) {
      if (!checkStability || !outcome.rect) {
        return outcome.value;
      }
      if (lastRect && rectsMatchWithin1Px(lastRect, outcome.rect)) {
        return outcome.value;
      }
      lastRect = outcome.rect;
      if (Date.now() >= deadline) {
        return outcome.value;
      }
      const remaining = deadline - Date.now();
      await new Promise(resolve => setTimeout(resolve, Math.min(STABILITY_POLL_INTERVAL_MS, Math.max(10, remaining))));
      continue;
    }
    lastRect = null;
    if (!outcome.retryable || Date.now() >= deadline) {
      throw new Error(outcome.error);
    }
    const remaining = deadline - Date.now();
    await new Promise(resolve => setTimeout(resolve, Math.min(ACTIONABILITY_POLL_INTERVAL_MS, Math.max(10, remaining))));
  }
}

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
    modifiers?: BrowserKeyModifier[];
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

  let frameCtx = await ctx.resolveFrameContext(params.frame);
  const { spec, fallbackSemantic } = ctx.buildTargetSpecWithHealing(params.selector, params.target);
  const refMeta = spec.isRef ? ctx.getRefMeta(spec.refId) : undefined;
  if (params.frame === undefined && refMeta?.sessionId) {
    frameCtx = await ctx.resolveFrameContext(refMeta.sessionId).catch(() => frameCtx);
  }
  const synthetic = params.synthetic === true || (Boolean(frameCtx.executionContextId) && !frameCtx.offsetResolved);
  const force = params.force === true;
  const effectiveSessionId = frameCtx.sessionId ?? refMeta?.sessionId;
  const actionTimeoutMs = resolveActionTimeoutMs(params.actionTimeoutMs);

  // Phase 2.1: Zero-DOM-mutation backendNodeId resolution for AXTree @eN refs
  if (spec.isRef && typeof refMeta?.backendNodeId === "number" && !synthetic) {
    const backendNodeId = refMeta.backendNodeId;
    const axOutcome = await pollActionable<{
      stale: boolean;
      syntheticUsed?: boolean;
      x?: number;
      y?: number;
    }>(
      actionTimeoutMs,
      async () => {
        ctx.assertNoActiveDialog();
        const resolved = await ctx.send("DOM.resolveNode", { backendNodeId }, 5000, effectiveSessionId).catch(() => null);
        const objectId = typeof resolved?.object?.objectId === "string" ? resolved.object.objectId : undefined;
        if (!objectId) {
          const box = await resolveBackendNodeForInteraction(backendNodeId, ctx.send, effectiveSessionId);
          if (box) {
            return { done: true, value: { stale: false, x: box.x, y: box.y }, rect: box.rect };
          }
          return { done: true, value: { stale: true } };
        }
        try {
          const checkRes = await ctx.send(
            "Runtime.callFunctionOn",
            {
              objectId,
              functionDeclaration: AX_CLICK_PROBE_FN,
              arguments: [{ value: force }, { value: spec.rawLabel }],
              returnByValue: true
            },
            5000,
            effectiveSessionId
          ).catch(() => null);
          const checkVal = asCdpRecord(checkRes?.result?.value);
          if (checkVal.stale === true) {
            return { done: true, value: { stale: true } };
          }
          if (checkVal.ok === true) {
            if (checkVal.syntheticUsed === true) {
              return { done: true, value: { stale: false, syntheticUsed: true } };
            }
            return {
              done: true,
              value: {
                stale: false,
                syntheticUsed: false,
                x: typeof checkVal.x === "number" ? checkVal.x : undefined,
                y: typeof checkVal.y === "number" ? checkVal.y : undefined
              },
              rect: extractRectSnapshot(checkVal.rect)
            };
          }
          if (checkVal.ok === false) {
            return {
              done: false,
              retryable: checkVal.retryable !== false,
              error: typeof checkVal.error === "string" ? checkVal.error : `Failed to click target: ${spec.rawLabel}`
            };
          }
          const box = await resolveBackendNodeForInteraction(backendNodeId, ctx.send, effectiveSessionId);
          if (box) {
            return { done: true, value: { stale: false, x: box.x, y: box.y }, rect: box.rect };
          }
          return { done: true, value: { stale: true } };
        } finally {
          await ctx.send("Runtime.releaseObject", { objectId }, 3000, effectiveSessionId).catch(() => {});
        }
      },
      { requireStableRect: !force }
    );
    if (!axOutcome.stale) {
      if (axOutcome.syntheticUsed) {
        ctx.recordStep(
          { action: "click", selector: params.selector, target: params.target, ...(params.frame !== undefined ? { frame: params.frame } : {}), button, clickCount },
          { refMeta }
        );
        return { ok: true, selector: spec.rawLabel, trusted: false };
      }
      if (typeof axOutcome.x === "number" && typeof axOutcome.y === "number") {
        const clickX = axOutcome.x + frameCtx.offsetX;
        const clickY = axOutcome.y + frameCtx.offsetY;
        await dispatchClick(clickX, clickY, button, clickCount);
        ctx.recordStep(
          { action: "click", selector: params.selector, target: params.target, ...(params.frame !== undefined ? { frame: params.frame } : {}), button, clickCount },
          { refMeta }
        );
        return {
          ok: true,
          selector: spec.rawLabel,
          x: Math.round(clickX),
          y: Math.round(clickY),
          trusted: true
        };
      }
    }
  }

  const expr = buildClickProbeExpression({ spec, fallbackSemantic, synthetic, force });

  const canRetryContext = !synthetic && !force && frameCtx.executionContextId === undefined && !effectiveSessionId;
  const val = await pollActionable(
    actionTimeoutMs,
    async () => {
      ctx.assertNoActiveDialog();
      const evalClick = () =>
        ctx.send(
          "Runtime.evaluate",
          {
            expression: expr,
            returnByValue: true,
            ...(frameCtx.executionContextId !== undefined ? { contextId: frameCtx.executionContextId } : {})
          },
          params.timeoutMs || 30000,
          effectiveSessionId
        );
      const res = canRetryContext ? await withExecutionContextRetry(evalClick) : await evalClick();
      const v = asCdpRecord(res?.result?.value);
      if (v.success) {
        return { done: true, value: v, rect: extractRectSnapshot(v.rect) };
      }
      return {
        done: false,
        retryable: v.retryable === true,
        error: typeof v.error === "string" ? v.error : `Failed to click target: ${spec.rawLabel}`
      };
    },
    { requireStableRect: !force && !synthetic }
  );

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
  const refMeta = spec.isRef ? ctx.getRefMeta(spec.refId) : undefined;
  const effectiveSessionId = frameCtx.sessionId ?? refMeta?.sessionId;
  const actionTimeoutMs = resolveActionTimeoutMs(params.actionTimeoutMs);
  const force = params.force === true;

  // Phase 2.1: Zero-DOM-mutation backendNodeId resolution for AXTree @eN refs
  if (spec.isRef && typeof refMeta?.backendNodeId === "number") {
    const backendNodeId = refMeta.backendNodeId;
    const axProbe = await pollActionable<{
      stale: boolean;
      isSensitive?: boolean;
      fieldHint?: string;
      fieldHints?: string[];
    }>(
      actionTimeoutMs,
      async () => {
        ctx.assertNoActiveDialog();
        const resolved = await ctx.send("DOM.resolveNode", { backendNodeId }, 5000, effectiveSessionId).catch(() => null);
        const objectId = typeof resolved?.object?.objectId === "string" ? resolved.object.objectId : undefined;
        if (!objectId) {
          return { done: true, value: { stale: true } };
        }
        try {
          const probeRes = await ctx.send(
            "Runtime.callFunctionOn",
            {
              objectId,
              functionDeclaration: AX_TYPE_PROBE_FN,
              arguments: [{ value: force }, { value: spec.rawLabel }],
              returnByValue: true
            },
            5000,
            effectiveSessionId
          ).catch(() => null);
          const pv = asCdpRecord(probeRes?.result?.value);
          if (pv.stale === true) {
            return { done: true, value: { stale: true } };
          }
          if (pv.ok === true) {
            return {
              done: true,
              value: {
                stale: false,
                isSensitive: Boolean(pv.isSensitive),
                fieldHint: typeof pv.fieldHint === "string" ? pv.fieldHint : undefined,
                fieldHints: Array.isArray(pv.fieldHints)
                  ? pv.fieldHints.filter((v: unknown): v is string => typeof v === "string" && v.trim().length > 0)
                  : undefined
              },
              rect: extractRectSnapshot(pv.rect)
            };
          }
          if (pv.ok === false) {
            return {
              done: false,
              retryable: pv.retryable !== false,
              error: typeof pv.error === "string" ? pv.error : `Failed to type into target: ${spec.rawLabel}`
            };
          }
          return { done: true, value: { stale: true } };
        } finally {
          await ctx.send("Runtime.releaseObject", { objectId }, 3000, effectiveSessionId).catch(() => {});
        }
      },
      { requireStableRect: !force }
    );

    if (!axProbe.stale) {
      const resolved = await ctx.send("DOM.resolveNode", { backendNodeId }, 5000, effectiveSessionId).catch(() => null);
      const objectId = typeof resolved?.object?.objectId === "string" ? resolved.object.objectId : undefined;
      if (objectId) {
        try {
          const typeRes = await ctx.send(
            "Runtime.callFunctionOn",
            {
              objectId,
              functionDeclaration: AX_TYPE_DOM_FN,
              arguments: [
                { value: text },
                { value: clearFirst },
                { value: inputMode }
              ],
              returnByValue: true
            },
            5000,
            effectiveSessionId
          ).catch(() => null);
          const tv = asCdpRecord(typeRes?.result?.value);
          if (tv.ok === true) {
            let resolvedMode: "insertText" | "dom" = "dom";
            let finalLength = typeof tv.length === "number" ? tv.length : text.length;
            if (tv.useInsertText) {
              resolvedMode = "insertText";
              if (text.length > 0) {
                await ctx.send("Input.insertText", { text }, 30000, effectiveSessionId);
              }
              finalLength = text.length;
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
                refMeta,
                isSensitive: Boolean(axProbe.isSensitive),
                fieldHint: axProbe.fieldHint,
                fieldHints: axProbe.fieldHints
              }
            );
            return {
              ok: true,
              selector: spec.rawLabel,
              textLength: finalLength,
              inputMode: resolvedMode,
              ...(pressEnter ? { pressedEnter: true } : {})
            };
          }
        } finally {
          await ctx.send("Runtime.releaseObject", { objectId }, 3000, effectiveSessionId).catch(() => {});
        }
      }
    }
  }

  // Probe target element to decide between CDP Input.insertText (best for contenteditable / forced insertText)
  // and React-safe native prototype setter (best for controlled <input> / <textarea>).
  const probeExpr = buildTypeProbeExpression({
    spec,
    fallbackSemantic,
    inputMode,
    clearFirst,
    force
  });
  const probe = await pollActionable(
    actionTimeoutMs,
    async () => {
      ctx.assertNoActiveDialog();
      const probeRes = await ctx.send("Runtime.evaluate", { expression: probeExpr, returnByValue: true, ...evalContext }, 30000, effectiveSessionId);
      const p = asCdpRecord(probeRes?.result?.value);
      if (p.found) {
        return { done: true, value: p, rect: extractRectSnapshot(p.rect) };
      }
      return {
        done: false,
        retryable: p.retryable === true,
        error: typeof p.error === "string" ? p.error : `Failed to type into target: ${spec.rawLabel}`
      };
    },
    { requireStableRect: params.force !== true }
  );

  let finalLength = text.length;
  let resolvedMode: "insertText" | "dom" = "dom";

  if (probe.useInsertText) {
    resolvedMode = "insertText";
    if (text.length > 0) {
      await ctx.send("Input.insertText", { text }, 30000, effectiveSessionId);
    }
    const lenRes = await ctx.send("Runtime.evaluate", {
      expression: `(() => {
          const el = document.activeElement;
          if (!el) return ${text.length};
          return el.isContentEditable ? (el.textContent || '').length : String(el.value ?? '').length;
        })()`,
      returnByValue: true,
      ...evalContext
    }, 30000, effectiveSessionId);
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

    const res = await ctx.send("Runtime.evaluate", { expression: expr, returnByValue: true, ...evalContext }, 30000, effectiveSessionId);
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
  rawSelectorOrParams: string | {
    selector?: string;
    target?: BrowserSemanticTarget;
    frame?: string | number;
    force?: boolean;
    actionTimeoutMs?: number;
  },
  ctx: BrowserInputActionsContext
): Promise<{ ok: boolean; selector: string }> {
  await ctx.ensureBrowser();
  ctx.assertNoActiveDialog();
  const params = typeof rawSelectorOrParams === "string"
    ? { selector: rawSelectorOrParams }
    : rawSelectorOrParams;
  let frameCtx = await ctx.resolveFrameContext(params.frame);
  const { spec, fallbackSemantic } = ctx.buildTargetSpecWithHealing(params.selector, params.target);
  const refMeta = spec.isRef ? ctx.getRefMeta(spec.refId) : undefined;
  if (params.frame === undefined && refMeta?.sessionId) {
    frameCtx = await ctx.resolveFrameContext(refMeta.sessionId).catch(() => frameCtx);
  }
  const effectiveSessionId = frameCtx.sessionId ?? refMeta?.sessionId;
  const force = params.force === true;
  const actionTimeoutMs = resolveActionTimeoutMs(params.actionTimeoutMs);

  if (spec.isRef && typeof refMeta?.backendNodeId === "number") {
    const backendNodeId = refMeta.backendNodeId;
    const axHover = await pollActionable<{ stale: boolean; x?: number; y?: number }>(
      actionTimeoutMs,
      async () => {
        ctx.assertNoActiveDialog();
        const resolved = await ctx.send("DOM.resolveNode", { backendNodeId }, 5000, effectiveSessionId).catch(() => null);
        const objectId = typeof resolved?.object?.objectId === "string" ? resolved.object.objectId : undefined;
        if (!objectId) {
          const box = await resolveBackendNodeForInteraction(backendNodeId, ctx.send, effectiveSessionId);
          if (box) return { done: true, value: { stale: false, x: box.x, y: box.y }, rect: box.rect };
          return { done: true, value: { stale: true } };
        }
        try {
          const hoverRes = await ctx.send(
            "Runtime.callFunctionOn",
            {
              objectId,
              functionDeclaration: AX_HOVER_PROBE_FN,
              arguments: [{ value: force }, { value: spec.rawLabel }],
              returnByValue: true
            },
            5000,
            effectiveSessionId
          ).catch(() => null);
          const hv = asCdpRecord(hoverRes?.result?.value);
          if (hv.stale === true) {
            return { done: true, value: { stale: true } };
          }
          if (hv.ok === true && typeof hv.x === "number" && typeof hv.y === "number") {
            return { done: true, value: { stale: false, x: hv.x, y: hv.y }, rect: extractRectSnapshot(hv.rect) };
          }
          if (hv.ok === false) {
            return {
              done: false,
              retryable: hv.retryable !== false,
              error: typeof hv.error === "string" ? hv.error : `Hover target missing or hidden: ${spec.rawLabel}`
            };
          }
          const box = await resolveBackendNodeForInteraction(backendNodeId, ctx.send, effectiveSessionId);
          if (box) return { done: true, value: { stale: false, x: box.x, y: box.y }, rect: box.rect };
          return { done: true, value: { stale: true } };
        } finally {
          await ctx.send("Runtime.releaseObject", { objectId }, 3000, effectiveSessionId).catch(() => {});
        }
      },
      { requireStableRect: !force }
    );
    if (!axHover.stale && typeof axHover.x === "number" && typeof axHover.y === "number") {
      await ctx.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: Math.round(axHover.x + frameCtx.offsetX),
        y: Math.round(axHover.y + frameCtx.offsetY)
      });
      ctx.recordStep(
        { action: "hover", selector: params.selector, target: params.target, ...(params.frame !== undefined ? { frame: params.frame } : {}) },
        { refMeta }
      );
      return { ok: true, selector: spec.rawLabel };
    }
  }

  const expression = buildHoverPointExpression({ spec, fallbackSemantic, force });
  const point = await pollActionable(
    actionTimeoutMs,
    async () => {
      ctx.assertNoActiveDialog();
      const evalHover = () =>
        ctx.send(
          "Runtime.evaluate",
          {
            expression,
            returnByValue: true,
            ...(frameCtx.executionContextId !== undefined ? { contextId: frameCtx.executionContextId } : {})
          },
          30000,
          effectiveSessionId
        );
      const result = !effectiveSessionId && frameCtx.executionContextId === undefined
        ? await withExecutionContextRetry(evalHover)
        : await evalHover();
      const p = asCdpRecord(result?.result?.value);
      if (typeof p.x === "number" && typeof p.y === "number") {
        return { done: true, value: { x: p.x, y: p.y }, rect: extractRectSnapshot(p.rect) };
      }
      return {
        done: false,
        retryable: p.retryable === true,
        error: typeof p.error === "string" && p.error ? p.error : "Hover target missing or hidden: " + spec.rawLabel
      };
    },
    { requireStableRect: params.force !== true }
  );
  await ctx.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: Math.round(point.x + frameCtx.offsetX),
    y: Math.round(point.y + frameCtx.offsetY)
  });
  ctx.recordStep(
    { action: "hover", selector: params.selector, target: params.target, ...(params.frame !== undefined ? { frame: params.frame } : {}) },
    { refMeta }
  );
  return { ok: true, selector: spec.rawLabel };
}

export async function executeBrowserDrag(
  params: BrowserDragParams,
  ctx: BrowserInputActionsContext
): Promise<BrowserDragResult> {
  await ctx.ensureBrowser();
  ctx.assertNoActiveDialog();

  const resolveEndpoint = async (
    label: "from" | "to",
    x?: number,
    y?: number,
    selector?: string,
    target?: BrowserSemanticTarget
  ): Promise<{ x: number; y: number }> => {
    if (typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)) {
      return { x: Math.round(x), y: Math.round(y) };
    }
    const { spec, fallbackSemantic } = ctx.buildTargetSpecWithHealing(selector, target);
    const refMeta = spec.isRef ? ctx.getRefMeta(spec.refId) : undefined;
    if (spec.isRef && typeof refMeta?.backendNodeId === "number") {
      const refFrameCtx = refMeta.sessionId
        ? await ctx.resolveFrameContext(refMeta.sessionId).catch(() => ({ offsetX: 0, offsetY: 0, offsetResolved: false }))
        : { offsetX: 0, offsetY: 0, offsetResolved: true };
      const resolved = await resolveBackendNodeForInteraction(refMeta.backendNodeId, ctx.send, refMeta.sessionId);
      if (resolved) {
        if (resolved.objectId) {
          await ctx.send("Runtime.releaseObject", { objectId: resolved.objectId }, 3000, refMeta.sessionId).catch(() => {});
        }
        return {
          x: Math.round(resolved.x + refFrameCtx.offsetX),
          y: Math.round(resolved.y + refFrameCtx.offsetY)
        };
      }
    }
    const expr = buildHoverPointExpression({ spec, fallbackSemantic });
    const res = await withExecutionContextRetry(() =>
      ctx.send("Runtime.evaluate", { expression: expr, returnByValue: true })
    );
    const pt = asCdpRecord(res?.result?.value);
    if (typeof pt.x !== "number" || typeof pt.y !== "number") {
      throw new Error(
        typeof pt.error === "string" && pt.error
          ? pt.error
          : `Drag ${label} target missing or hidden: ${spec.rawLabel}`
      );
    }
    return { x: Math.round(pt.x), y: Math.round(pt.y) };
  };

  const from = await resolveEndpoint("from", params.fromX, params.fromY, params.fromSelector, params.fromTarget);
  const steps = typeof params.steps === "number" && Number.isFinite(params.steps)
    ? Math.min(Math.max(Math.trunc(params.steps), 1), 40)
    : 8;

  await ctx.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: from.x,
    y: from.y,
    button: "none",
    buttons: 0,
    clickCount: 0
  });
  await ctx.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: from.x,
    y: from.y,
    button: "left",
    buttons: 1,
    clickCount: 1
  });

  let lastX = from.x;
  let lastY = from.y;
  let to: { x: number; y: number } = { x: from.x, y: from.y };
  try {
    to = await resolveEndpoint("to", params.toX, params.toY, params.toSelector, params.toTarget);
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const nx = Math.round(from.x + (to.x - from.x) * t);
      const ny = Math.round(from.y + (to.y - from.y) * t);
      lastX = nx;
      lastY = ny;
      await ctx.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: nx,
        y: ny,
        button: "left",
        buttons: 1,
        clickCount: 0
      });
    }
  } finally {
    await ctx.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: lastX,
      y: lastY,
      button: "left",
      buttons: 0,
      clickCount: 1
    }).catch(() => {});
  }

  ctx.recordStep({
    action: "drag",
    fromSelector: params.fromSelector,
    fromTarget: params.fromTarget,
    toSelector: params.toSelector,
    toTarget: params.toTarget,
    fromX: from.x,
    fromY: from.y,
    toX: to.x,
    toY: to.y,
    steps
  });

  return { ok: true, from, to, steps };
}

function resolveCdpKeyCode(key: string): string {
  if (/^[a-zA-Z]$/.test(key)) return `Key${key.toUpperCase()}`;
  if (/^[0-9]$/.test(key)) return `Digit${key}`;
  return key;
}

export async function executeBrowserKeypress(
  params: { key: string; modifiers?: BrowserKeyModifier[] },
  ctx: Pick<BrowserInputActionsContext, "ensureBrowser" | "send" | "recordStep">
): Promise<{ ok: boolean; key: string }> {
  await ctx.ensureBrowser();
  const keyCodes: Record<string, number> = {
    Enter: 13,
    Escape: 27,
    Tab: 9,
    Backspace: 8,
    Delete: 46,
    Insert: 45,
    Home: 36,
    End: 35,
    PageUp: 33,
    PageDown: 34,
    ArrowLeft: 37,
    ArrowUp: 38,
    ArrowRight: 39,
    ArrowDown: 40,
    Space: 32,
    F1: 112,
    F2: 113,
    F3: 114,
    F4: 115,
    F5: 116,
    F6: 117,
    F7: 118,
    F8: 119,
    F9: 120,
    F10: 121,
    F11: 122,
    F12: 123
  };
  const key = normalizeBrowserKey(params.key);
  if (!Object.hasOwn(keyCodes, key) && !/^[a-zA-Z0-9]$/.test(key)) {
    throw new Error("Unsupported key: " + params.key);
  }
  const mask: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
  const resolvedModifiers = (params.modifiers || []).map(item => resolveBrowserModifier(item));
  const modifiers = resolvedModifiers.reduce((sum, item) => sum | (mask[item] || 0), 0);
  const windowsVirtualKeyCode = keyCodes[key] ?? key.toUpperCase().charCodeAt(0);
  const code = resolveCdpKeyCode(key);
  const hasShortcutModifier = (modifiers & (1 | 2 | 4)) !== 0;
  let text: string | undefined;
  if (!hasShortcutModifier) {
    if (key === "Space") text = " ";
    else if (key === "Enter") text = "\r";
    else if (/^[a-zA-Z0-9]$/.test(key)) text = key;
  }
  const baseArgs = { key: key === "Space" ? " " : key, code, modifiers, windowsVirtualKeyCode };
  await ctx.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    ...baseArgs,
    ...(text !== undefined ? { text } : {})
  });
  await ctx.send("Input.dispatchKeyEvent", { type: "keyUp", ...baseArgs });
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

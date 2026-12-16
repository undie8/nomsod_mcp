import { promises as fs } from "node:fs";
import path from "node:path";
import type WebSocket from "ws";
import type {
  BrowserClickParams,
  BrowserScrollParams,
  BrowserScrollResult,
  BrowserSelectParams,
  BrowserSelectResult,
  BrowserSemanticTarget,
  BrowserStep,
  BrowserUploadFilesParams,
  BrowserUploadFilesResult,
  BrowserWaitParams,
  BrowserWaitResult
} from "../shared/browser-types.js";
import {
  IN_PAGE_FINDER_JS,
  normalizeTargetSpec,
  type RefSnapshotMeta
} from "./browser-dom-helpers.js";
import { resolveBrowserSelector } from "./browser-helpers.js";
import type { RecordCaptureContext } from "./browser-recorder.js";
import { withExecutionContextRetry } from "./browser-cdp-connection.js";
import { asCdpRecord, type CdpEventListener, type CdpSendFn } from "./browser-cdp-types.js";
import type { ResolvedFrameContext } from "./browser-frame-and-snapshot.js";

export interface BrowserPageActionsContext {
  ensureBrowser(): Promise<void>;
  assertNoActiveDialog(): void;
  send: CdpSendFn;
  on(method: string, callback: CdpEventListener): () => void;
  getActiveWs(): WebSocket | null;
  click(params: BrowserClickParams): Promise<unknown>;
  resolveFrameContext?: (frame?: string | number) => Promise<ResolvedFrameContext>;
  withRecordingSuppressed<T>(fn: () => Promise<T>): Promise<T>;
  buildTargetSpecWithHealing(
    selector?: string,
    target?: BrowserSemanticTarget
  ): {
    spec: ReturnType<typeof normalizeTargetSpec>;
    fallbackSemantic?: BrowserSemanticTarget;
  };
  getRefMeta(refId?: string): RefSnapshotMeta | undefined;
  recordStep(rawStep: BrowserStep, ctx?: RecordCaptureContext): void;
  pruneStaleInflightRequests(): void;
  getInflightRequestCount(): number;
  getLastNetworkActivityAt(): number;
}

export async function validateUploadFiles(rawFiles: unknown): Promise<string[]> {
  const files = Array.isArray(rawFiles) ? rawFiles : [];
  if (files.length === 0 || files.length > 20) {
    throw new Error("files must contain between 1 and 20 file paths");
  }
  const normalizeForSymlinkCheck = (p: string): string => {
    const normalized = path.normalize(p);
    if (
      process.platform === "darwin" &&
      (normalized.startsWith("/private/var/") || normalized.startsWith("/private/tmp/"))
    ) {
      return normalized.slice("/private".length);
    }
    return process.platform === "win32" ? normalized.toLowerCase() : normalized;
  };
  for (const filePath of files) {
    if (typeof filePath !== "string" || !path.isAbsolute(filePath)) {
      throw new Error("Each upload path must be an absolute local file path");
    }
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error("Upload paths must be regular files (symlinks and directories are rejected)");
    }
    const resolvedPath = path.resolve(filePath);
    const realPath = await fs.realpath(resolvedPath);
    if (normalizeForSymlinkCheck(realPath) !== normalizeForSymlinkCheck(resolvedPath)) {
      throw new Error("Upload paths must not traverse symlinks");
    }
  }
  return files as string[];
}

export async function executeBrowserWaitFor(
  params: BrowserWaitParams,
  ctx: BrowserPageActionsContext
): Promise<BrowserWaitResult> {
  await ctx.ensureBrowser();
  ctx.assertNoActiveDialog();
  const frameCtx: ResolvedFrameContext =
    params.frame !== undefined && ctx.resolveFrameContext
      ? await ctx.resolveFrameContext(params.frame)
      : { offsetX: 0, offsetY: 0, offsetResolved: true };
  const timeout = Math.min(Math.max(params.timeoutMs || 10000, 200), 30000);
  const started = Date.now();

  const hasSelectorOrTarget = Boolean(
    (params.selector && params.selector.trim()) ||
    (params.target && (params.target.selector || params.target.text || params.target.role || params.target.label || params.target.placeholder))
  );
  const hasText = typeof params.text === "string" && params.text.length > 0;
  const hasTextGone = typeof params.textGone === "string" && params.textGone.length > 0;
  const hasUrlContains = typeof params.urlContains === "string" && params.urlContains.length > 0;
  const hasNetworkIdle = typeof params.networkIdleMs === "number" && params.networkIdleMs > 0;

  if (!hasSelectorOrTarget && !hasText && !hasTextGone && !hasUrlContains && !hasNetworkIdle) {
    throw new Error("waitFor requires at least one condition: selector, target, text, textGone, urlContains, or networkIdleMs");
  }

  const targetBundle = hasSelectorOrTarget
    ? ctx.buildTargetSpecWithHealing(params.selector, params.target)
    : null;
  const spec = targetBundle?.spec ?? null;
  const fallbackSemantic = targetBundle?.fallbackSemantic;
  const refMeta = spec?.isRef ? ctx.getRefMeta(spec.refId) : undefined;
  const effectiveSessionId = frameCtx.sessionId ?? refMeta?.sessionId;

  const conditionParts: string[] = [];
  if (spec) conditionParts.push(params.hidden ? `hidden(${spec.rawLabel})` : `element(${spec.rawLabel})`);
  if (hasText) conditionParts.push(`text(${params.text})`);
  if (hasTextGone) conditionParts.push(`textGone(${params.textGone})`);
  if (hasUrlContains) conditionParts.push(`urlContains(${params.urlContains})`);
  if (hasNetworkIdle) conditionParts.push(`networkIdle(${params.networkIdleMs}ms)`);
  const conditionLabel = conditionParts.join(" && ");

  const expression = `
      (function() {
        ${IN_PAGE_FINDER_JS}
        const spec = ${JSON.stringify(spec ? { cssSelector: spec.cssSelector, semantic: spec.semantic } : null)};
        const fallbackSpec = ${JSON.stringify(fallbackSemantic ? { semantic: fallbackSemantic } : null)};
        const rawLabel = ${JSON.stringify(spec?.rawLabel ?? "")};
        const requireVisible = ${Boolean(params.visible) ? "true" : "false"};
        const requireHidden = ${Boolean(params.hidden) ? "true" : "false"};
        const wantText = ${JSON.stringify(hasText ? params.text : null)};
        const goneText = ${JSON.stringify(hasTextGone ? params.textGone : null)};
        const urlNeedle = ${JSON.stringify(hasUrlContains ? params.urlContains : null)};

        if (urlNeedle && !location.href.includes(urlNeedle)) return false;

        if (spec) {
          let el = __nomsodFindElement(spec);
          if (!el && fallbackSpec) {
            const healed = __nomsodFindUniqueFallback(fallbackSpec, rawLabel);
            if (healed.el) el = healed.el;
          }
          if (requireHidden) {
            if (el && __nomsodIsVisible(el)) return false;
          } else {
            if (!el) return false;
            if (requireVisible && !__nomsodIsVisible(el)) return false;
          }
        }

        if (wantText || goneText) {
          const bodyText = (document.body && (document.body.innerText || document.body.textContent)) || '';
          if (wantText && !bodyText.includes(wantText)) return false;
          if (goneText && bodyText.includes(goneText)) return false;
        }

        return true;
      })()
    `;

  const needsDomCheck = hasSelectorOrTarget || hasText || hasTextGone || hasUrlContains;
  while (Date.now() - started < timeout) {
    ctx.assertNoActiveDialog();
    let domOk = true;
    if (needsDomCheck) {
      let handledByBackendNode = false;
      if (spec?.isRef && typeof refMeta?.backendNodeId === "number") {
        const resolved = await ctx.send("DOM.resolveNode", { backendNodeId: refMeta.backendNodeId }, 5000, effectiveSessionId).catch(() => null);
        const objectId = typeof resolved?.object?.objectId === "string" ? resolved.object.objectId : undefined;
        if (objectId) {
          try {
            const checkRes = await ctx.send(
              "Runtime.callFunctionOn",
              {
                objectId,
                functionDeclaration: `function(requireVisible, requireHidden, wantText, goneText, urlNeedle) {
                  if (!this || !this.isConnected) return { stale: true };
                  if (urlNeedle && !location.href.includes(urlNeedle)) return { ok: false };
                  const style = typeof getComputedStyle === 'function' ? getComputedStyle(this) : null;
                  const rect = this.getBoundingClientRect ? this.getBoundingClientRect() : { width: 1, height: 1 };
                  const isVis = Boolean((!style || (style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0')) && rect.width > 0 && rect.height > 0);
                  if (requireHidden) {
                    if (isVis) return { ok: false };
                  } else {
                    if (requireVisible && !isVis) return { ok: false };
                  }
                  if (wantText || goneText) {
                    const bodyText = (document.body && (document.body.innerText || document.body.textContent)) || '';
                    if (wantText && !bodyText.includes(wantText)) return { ok: false };
                    if (goneText && bodyText.includes(goneText)) return { ok: false };
                  }
                  return { ok: true };
                }`,
                arguments: [
                  { value: Boolean(params.visible) },
                  { value: Boolean(params.hidden) },
                  { value: hasText ? params.text : null },
                  { value: hasTextGone ? params.textGone : null },
                  { value: hasUrlContains ? params.urlContains : null }
                ],
                returnByValue: true
              },
              5000,
              effectiveSessionId
            ).catch(() => null);
            const cv = asCdpRecord(checkRes?.result?.value);
            if (cv.stale !== true && typeof cv.ok === "boolean") {
              handledByBackendNode = true;
              domOk = cv.ok;
            }
          } finally {
            await ctx.send("Runtime.releaseObject", { objectId }, 3000, effectiveSessionId).catch(() => {});
          }
        }
      }
      if (!handledByBackendNode) {
        const evalWait = () =>
          ctx.send(
            "Runtime.evaluate",
            {
              expression,
              returnByValue: true,
              ...(frameCtx.executionContextId !== undefined ? { contextId: frameCtx.executionContextId } : {})
            },
            5000,
            effectiveSessionId
          );
        const result = !effectiveSessionId && frameCtx.executionContextId === undefined
          ? await withExecutionContextRetry(evalWait)
          : await evalWait();
        domOk = result?.result?.value === true;
      }
    }
    if (hasNetworkIdle) {
      ctx.pruneStaleInflightRequests();
    }
    const networkOk = !hasNetworkIdle || (
      ctx.getInflightRequestCount() === 0 &&
      Date.now() - ctx.getLastNetworkActivityAt() >= (params.networkIdleMs ?? 500)
    );
    if (domOk && networkOk) {
      ctx.recordStep(
        {
          action: "wait",
          selector: params.selector,
          target: params.target,
          text: params.text,
          textGone: params.textGone,
          urlContains: params.urlContains,
          visible: params.visible,
          hidden: params.hidden,
          networkIdleMs: params.networkIdleMs
        },
        { refMeta: ctx.getRefMeta(spec?.refId) }
      );
      return {
        ok: true,
        ...(spec ? { selector: spec.rawLabel } : {}),
        condition: conditionLabel,
        elapsedMs: Date.now() - started
      };
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("Timed out waiting for: " + conditionLabel);
}

export async function executeBrowserScroll(
  params: BrowserScrollParams,
  ctx: BrowserPageActionsContext
): Promise<BrowserScrollResult> {
  await ctx.ensureBrowser();
  ctx.assertNoActiveDialog();
  const frameCtx: ResolvedFrameContext =
    params.frame !== undefined && ctx.resolveFrameContext
      ? await ctx.resolveFrameContext(params.frame)
      : { offsetX: 0, offsetY: 0, offsetResolved: true };
  const evalCtx = frameCtx.executionContextId !== undefined ? { contextId: frameCtx.executionContextId } : {};
  const amount = typeof params.amount === "number" && Number.isFinite(params.amount)
    ? Math.min(Math.max(Math.trunc(params.amount), 10), 10_000)
    : 500;
  let deltaX = typeof params.deltaX === "number" && Number.isFinite(params.deltaX) ? params.deltaX : 0;
  let deltaY = typeof params.deltaY === "number" && Number.isFinite(params.deltaY) ? params.deltaY : 0;
  if (deltaX === 0 && deltaY === 0) {
    const dir = params.direction ?? "down";
    if (dir === "down") deltaY = amount;
    else if (dir === "up") deltaY = -amount;
    else if (dir === "right") deltaX = amount;
    else if (dir === "left") deltaX = -amount;
  }

  const hasTarget = Boolean(
    (params.selector && params.selector.trim()) ||
    (params.target && (params.target.selector || params.target.text || params.target.role || params.target.label || params.target.placeholder))
  );
  const useMouseWheel = params.useMouseWheel === true;

  if (hasTarget) {
    const { spec, fallbackSemantic } = ctx.buildTargetSpecWithHealing(params.selector, params.target);
    const refMeta = spec.isRef ? ctx.getRefMeta(spec.refId) : undefined;
    let targetFrameCtx = frameCtx;
    if (params.frame === undefined && refMeta?.sessionId && ctx.resolveFrameContext) {
      targetFrameCtx = await ctx.resolveFrameContext(refMeta.sessionId).catch(() => frameCtx);
    }
    const effectiveSessionId = targetFrameCtx.sessionId ?? refMeta?.sessionId;

    if (spec.isRef && typeof refMeta?.backendNodeId === "number") {
      const resolved = await ctx.send("DOM.resolveNode", { backendNodeId: refMeta.backendNodeId }, 5000, effectiveSessionId).catch(() => null);
      const objectId = typeof resolved?.object?.objectId === "string" ? resolved.object.objectId : undefined;
      if (objectId) {
        try {
          const scrollRes = await ctx.send(
            "Runtime.callFunctionOn",
            {
              objectId,
              functionDeclaration: `function(useMouseWheel, dx, dy) {
                if (!this || !this.isConnected) return { stale: true };
                if (useMouseWheel) {
                  if (this.scrollIntoView) this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
                  const r = this.getBoundingClientRect();
                  return { ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2 };
                }
                if (typeof this.scrollBy === 'function') {
                  this.scrollBy({ left: dx, top: dy, behavior: 'instant' });
                } else {
                  this.scrollLeft = (this.scrollLeft || 0) + dx;
                  this.scrollTop = (this.scrollTop || 0) + dy;
                }
                return { ok: true };
              }`,
              arguments: [{ value: useMouseWheel }, { value: deltaX }, { value: deltaY }],
              returnByValue: true
            },
            5000,
            effectiveSessionId
          ).catch(() => null);
          const sv = asCdpRecord(scrollRes?.result?.value);
          if (sv.ok === true) {
            if (useMouseWheel) {
              const wx = (typeof sv.x === "number" ? Math.round(sv.x) : 400) + Math.round(targetFrameCtx.offsetX);
              const wy = (typeof sv.y === "number" ? Math.round(sv.y) : 300) + Math.round(targetFrameCtx.offsetY);
              await ctx.send("Input.dispatchMouseEvent", {
                type: "mouseWheel",
                x: wx,
                y: wy,
                deltaX,
                deltaY
              });
            }
            ctx.recordStep(
              { action: "scroll", selector: params.selector, target: params.target, direction: params.direction, amount, deltaX, deltaY, ...(useMouseWheel ? { useMouseWheel: true } : {}) },
              { refMeta }
            );
            return {
              ok: true,
              deltaX,
              deltaY,
              ...(useMouseWheel ? { mouseWheel: true } : {})
            };
          }
        } finally {
          await ctx.send("Runtime.releaseObject", { objectId }, 3000, effectiveSessionId).catch(() => {});
        }
      }
    }

    const expr = `
      (function() {
        ${IN_PAGE_FINDER_JS}
        const primarySpec = ${JSON.stringify({ cssSelector: spec.cssSelector, semantic: spec.semantic })};
        const fallbackSpec = ${JSON.stringify(fallbackSemantic ? { semantic: fallbackSemantic } : null)};
        let el = __nomsodFindElement(primarySpec);
        let healedRef = false;
        if (!el && fallbackSpec) {
          const healed = __nomsodFindUniqueFallback(fallbackSpec, ${JSON.stringify(spec.rawLabel)});
          if (healed.error) return { ok: false, error: healed.error };
          if (healed.el) {
            el = healed.el;
            healedRef = true;
          }
        }
        if (!el) return { ok: false, error: 'Scroll target not found: ' + ${JSON.stringify(spec.rawLabel)} };
        if (${useMouseWheel ? "true" : "false"}) {
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          const r = el.getBoundingClientRect();
          return { ok: true, healedRef, x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }
        el.scrollBy({ left: ${deltaX}, top: ${deltaY}, behavior: 'instant' });
        return { ok: true, healedRef };
      })()
    `;
    const res = await ctx.send("Runtime.evaluate", { expression: expr, returnByValue: true, ...evalCtx }, 30000, effectiveSessionId);
    const scrollVal = asCdpRecord(res?.result?.value);
    if (!scrollVal.ok) {
      throw new Error(typeof scrollVal.error === "string" ? scrollVal.error : `Failed to scroll target: ${spec.rawLabel}`);
    }
    if (useMouseWheel) {
      const wx = (typeof scrollVal.x === "number" ? Math.round(scrollVal.x) : 400) + Math.round(targetFrameCtx.offsetX);
      const wy = (typeof scrollVal.y === "number" ? Math.round(scrollVal.y) : 300) + Math.round(targetFrameCtx.offsetY);
      await ctx.send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: wx,
        y: wy,
        deltaX,
        deltaY
      });
    }
    ctx.recordStep(
      { action: "scroll", selector: params.selector, target: params.target, direction: params.direction, amount, deltaX, deltaY, ...(useMouseWheel ? { useMouseWheel: true } : {}) },
      { refMeta: ctx.getRefMeta(spec.refId) }
    );
    return {
      ok: true,
      deltaX,
      deltaY,
      ...(scrollVal.healedRef ? { healedRef: true } : {}),
      ...(useMouseWheel ? { mouseWheel: true } : {})
    };
  }

  if (useMouseWheel) {
    const vpRes = await ctx.send("Runtime.evaluate", {
      expression: "({ x: Math.round((window.innerWidth || 800) / 2), y: Math.round((window.innerHeight || 600) / 2) })",
      returnByValue: true
    }).catch(() => null);
    const vp = asCdpRecord(vpRes?.result?.value);
    const wx = typeof vp.x === "number" ? vp.x : 400;
    const wy = typeof vp.y === "number" ? vp.y : 300;
    await ctx.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: wx,
      y: wy,
      deltaX,
      deltaY
    });
    ctx.recordStep({ action: "scroll", direction: params.direction ?? "down", amount, deltaX, deltaY, useMouseWheel: true });
    return { ok: true, deltaX, deltaY, mouseWheel: true };
  }

  await ctx.send("Runtime.evaluate", {
    expression: `window.scrollBy({ left: ${deltaX}, top: ${deltaY}, behavior: 'instant' })`,
    returnByValue: true,
    ...evalCtx
  }, 30000, frameCtx.sessionId);
  ctx.recordStep({ action: "scroll", ...(params.frame !== undefined ? { frame: params.frame } : {}), direction: params.direction ?? "down", amount, deltaX, deltaY });
  return { ok: true, deltaX, deltaY };
}

export async function executeBrowserSelectOption(
  params: BrowserSelectParams,
  ctx: BrowserPageActionsContext
): Promise<BrowserSelectResult> {
  await ctx.ensureBrowser();
  ctx.assertNoActiveDialog();
  const frameCtx: ResolvedFrameContext =
    params.frame !== undefined && ctx.resolveFrameContext
      ? await ctx.resolveFrameContext(params.frame)
      : { offsetX: 0, offsetY: 0, offsetResolved: true };
  const evalCtx = frameCtx.executionContextId !== undefined ? { contextId: frameCtx.executionContextId } : {};
  const { spec, fallbackSemantic } = ctx.buildTargetSpecWithHealing(params.selector, params.target);
  const refMeta = spec.isRef ? ctx.getRefMeta(spec.refId) : undefined;
  const effectiveSessionId = frameCtx.sessionId ?? refMeta?.sessionId;
  const force = params.force === true;
  const actionTimeoutMs = typeof params.actionTimeoutMs === "number" && Number.isFinite(params.actionTimeoutMs)
    ? Math.min(Math.max(Math.trunc(params.actionTimeoutMs), 0), 15_000)
    : 1200;
  const checkStability = !force && actionTimeoutMs > 0;
  const buildSelectExpr = (expectedRect: { x: number; y: number; width: number; height: number } | null) => `
    (function() {
      ${IN_PAGE_FINDER_JS}
      const primarySpec = ${JSON.stringify({ cssSelector: spec.cssSelector, semantic: spec.semantic })};
      const fallbackSpec = ${JSON.stringify(fallbackSemantic ? { semantic: fallbackSemantic } : null)};
      const force = ${force ? "true" : "false"};
      const checkStability = ${checkStability ? "true" : "false"};
      const expectedRect = ${JSON.stringify(expectedRect)};
      let el = __nomsodFindElement(primarySpec);
      if (!el && fallbackSpec) {
        const healed = __nomsodFindUniqueFallback(fallbackSpec, ${JSON.stringify(spec.rawLabel)});
        if (healed.error) return { ok: false, retryable: false, error: healed.error };
        el = healed.el;
      }
      if (!el || el.tagName.toLowerCase() !== 'select') {
        return { ok: false, retryable: true, error: 'Select element not found: ' + ${JSON.stringify(spec.rawLabel)} };
      }
      if (!force && (el.disabled === true || el.getAttribute('aria-disabled') === 'true')) {
        return { ok: false, retryable: true, error: 'Select blocked: element is disabled (' + ${JSON.stringify(spec.rawLabel)} + ')' };
      }
      const style = getComputedStyle(el);
      if (!force && (style.display === 'none' || style.visibility === 'hidden')) {
        return { ok: false, retryable: true, error: 'Select blocked: element is not visible (' + ${JSON.stringify(spec.rawLabel)} + ')' };
      }
      const rect = el.getBoundingClientRect();
      if (!force && (rect.width <= 0 || rect.height <= 0)) {
        return { ok: false, retryable: true, error: 'Select blocked: element has zero bounding box (0x0) (' + ${JSON.stringify(spec.rawLabel)} + ')' };
      }
      if (checkStability) {
        const curRect = { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
        if (
          !expectedRect ||
          Math.abs(curRect.x - expectedRect.x) >= 1 ||
          Math.abs(curRect.y - expectedRect.y) >= 1 ||
          Math.abs(curRect.width - expectedRect.width) >= 1 ||
          Math.abs(curRect.height - expectedRect.height) >= 1
        ) {
          return { ok: false, retryable: true, stabilityRect: curRect, error: 'Waiting for stable bounding box' };
        }
      }
      const wantVal = ${JSON.stringify(params.value ?? null)};
      const wantLabel = ${JSON.stringify(params.label ?? null)};
      const options = Array.from(el.options || []);
      const match = options.find(opt =>
        (wantVal !== null && opt.value === wantVal) ||
        (wantLabel !== null && (opt.textContent || '').trim() === wantLabel)
      );
      if (!match) {
        return { ok: false, retryable: true, error: 'Option not found in select: ' + ${JSON.stringify(params.value ?? params.label ?? "")} };
      }
      const prevValue = el.value;
      const win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      const SelectCtor = win.HTMLSelectElement || HTMLSelectElement;
      const descriptor = Object.getOwnPropertyDescriptor(SelectCtor.prototype, 'value');
      if (descriptor && typeof descriptor.set === 'function') {
        descriptor.set.call(el, match.value);
      } else {
        el.value = match.value;
      }
      const tracker = el._valueTracker;
      if (tracker && typeof tracker.setValue === 'function') {
        tracker.setValue(prevValue);
      }
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      return { ok: true, value: match.value, label: (match.textContent || '').trim() };
    })()
  `;
  const deadline = Date.now() + actionTimeoutMs;
  let expectedRect: { x: number; y: number; width: number; height: number } | null = null;
  let val: Record<string, unknown> = {};
  for (;;) {
    ctx.assertNoActiveDialog();
    let handledByBackendNode = false;
    if (spec.isRef && typeof refMeta?.backendNodeId === "number") {
      const resolved = await ctx.send("DOM.resolveNode", { backendNodeId: refMeta.backendNodeId }, 5000, effectiveSessionId).catch(() => null);
      const objectId = typeof resolved?.object?.objectId === "string" ? resolved.object.objectId : undefined;
      if (objectId) {
        try {
          const selectRes = await ctx.send(
            "Runtime.callFunctionOn",
            {
              objectId,
              functionDeclaration: `function(force, checkStability, expectedRect, wantVal, wantLabel, rawLabel, optionLabel) {
                if (!this || !this.isConnected) return { stale: true };
                if (!this.tagName || this.tagName.toLowerCase() !== 'select') {
                  return { ok: false, retryable: true, error: 'Select element not found: ' + rawLabel };
                }
                if (!force && (this.disabled === true || (this.getAttribute && this.getAttribute('aria-disabled') === 'true'))) {
                  return { ok: false, retryable: true, error: 'Select blocked: element is disabled (' + rawLabel + ')' };
                }
                const style = typeof getComputedStyle === 'function' ? getComputedStyle(this) : null;
                if (!force && style && (style.display === 'none' || style.visibility === 'hidden')) {
                  return { ok: false, retryable: true, error: 'Select blocked: element is not visible (' + rawLabel + ')' };
                }
                const rect = this.getBoundingClientRect();
                if (!force && (rect.width <= 0 || rect.height <= 0)) {
                  return { ok: false, retryable: true, error: 'Select blocked: element has zero bounding box (0x0) (' + rawLabel + ')' };
                }
                if (checkStability) {
                  const curRect = { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
                  if (
                    !expectedRect ||
                    Math.abs(curRect.x - expectedRect.x) >= 1 ||
                    Math.abs(curRect.y - expectedRect.y) >= 1 ||
                    Math.abs(curRect.width - expectedRect.width) >= 1 ||
                    Math.abs(curRect.height - expectedRect.height) >= 1
                  ) {
                    return { ok: false, retryable: true, stabilityRect: curRect, error: 'Waiting for stable bounding box' };
                  }
                }
                const options = Array.from(this.options || []);
                const match = options.find(opt =>
                  (wantVal !== null && opt.value === wantVal) ||
                  (wantLabel !== null && (opt.textContent || '').trim() === wantLabel)
                );
                if (!match) {
                  return { ok: false, retryable: true, error: 'Option not found in select: ' + optionLabel };
                }
                const prevValue = this.value;
                const win = (this.ownerDocument && this.ownerDocument.defaultView) || window;
                const SelectCtor = win.HTMLSelectElement || HTMLSelectElement;
                const descriptor = Object.getOwnPropertyDescriptor(SelectCtor.prototype, 'value');
                if (descriptor && typeof descriptor.set === 'function') descriptor.set.call(this, match.value);
                else this.value = match.value;
                const tracker = this._valueTracker;
                if (tracker && typeof tracker.setValue === 'function') tracker.setValue(prevValue);
                this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
                this.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
                return { ok: true, value: match.value, label: (match.textContent || '').trim() };
              }`,
              arguments: [
                { value: force },
                { value: checkStability },
                { value: expectedRect },
                { value: params.value ?? null },
                { value: params.label ?? null },
                { value: spec.rawLabel },
                { value: params.value ?? params.label ?? "" }
              ],
              returnByValue: true
            },
            5000,
            effectiveSessionId
          ).catch(() => null);
          val = asCdpRecord(selectRes?.result?.value);
          if (val.stale !== true && typeof val.ok === "boolean") {
            handledByBackendNode = true;
          }
        } finally {
          await ctx.send("Runtime.releaseObject", { objectId }, 3000, effectiveSessionId).catch(() => {});
        }
      }
    }
    if (!handledByBackendNode) {
      const res = await ctx.send("Runtime.evaluate", { expression: buildSelectExpr(expectedRect), returnByValue: true, ...evalCtx }, 30000, effectiveSessionId);
      val = asCdpRecord(res?.result?.value);
    }
    if (val.ok) break;
    const stabilityRect = val.stabilityRect && typeof val.stabilityRect === "object"
      ? (val.stabilityRect as { x: number; y: number; width: number; height: number })
      : null;
    if (stabilityRect) {
      expectedRect = stabilityRect;
    } else {
      expectedRect = null;
    }
    if (val.retryable !== true || Date.now() >= deadline) {
      throw new Error(typeof val.error === "string" ? val.error : `Failed to select option in ${spec.rawLabel}`);
    }
    const remaining = deadline - Date.now();
    await new Promise(resolve => setTimeout(resolve, Math.min(stabilityRect ? 40 : 100, Math.max(10, remaining))));
  }
  const selectedValue = typeof val.value === "string" ? val.value : "";
  const selectedLabel = typeof val.label === "string" ? val.label : "";
  ctx.recordStep(
    { action: "select", selector: params.selector, target: params.target, value: selectedValue, label: selectedLabel },
    { refMeta: ctx.getRefMeta(spec.refId) }
  );
  return { ok: true, selector: spec.rawLabel, value: selectedValue, label: selectedLabel };
}

export async function executeBrowserUploadFiles(
  params: BrowserUploadFilesParams,
  ctx: BrowserPageActionsContext
): Promise<BrowserUploadFilesResult> {
  const files = await validateUploadFiles(params.files);
  await ctx.ensureBrowser();
  ctx.assertNoActiveDialog();
  const frameCtx: ResolvedFrameContext =
    params.frame !== undefined && ctx.resolveFrameContext
      ? await ctx.resolveFrameContext(params.frame)
      : { offsetX: 0, offsetY: 0, offsetResolved: true };
  const evalCtx = frameCtx.executionContextId !== undefined ? { contextId: frameCtx.executionContextId } : {};

  // Atomic file-chooser interception mode for SPA proxy upload buttons (always disarmed in finally)
  if (params.triggerSelector || params.triggerTarget) {
    const timeoutMs = Math.min(Math.max(params.timeoutMs || 10_000, 500), 30_000);
    const triggerSpec = normalizeTargetSpec(params.triggerSelector, params.triggerTarget, resolveBrowserSelector);
    await ctx.send("Page.setInterceptFileChooserDialog", { enabled: true });
    const activeWs = ctx.getActiveWs();
    let unsub: (() => void) = () => {};
    let timer: NodeJS.Timeout | undefined;
    let onWsClose: (() => void) | undefined;
    let settled = false;
    try {
      const chooserPromise = new Promise<{ backendNodeId?: number }>((resolve, reject) => {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new Error(`Timed out waiting for file chooser dialog after clicking ${triggerSpec.rawLabel}`));
        }, timeoutMs);
        onWsClose = () => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          reject(new Error(`CDP connection closed while waiting for file chooser dialog after clicking ${triggerSpec.rawLabel}`));
        };
        activeWs?.once("close", onWsClose);
        unsub = ctx.on("Page.fileChooserOpened", (evt: unknown) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          const backendNodeId = evt && typeof evt === "object" && typeof (evt as { backendNodeId?: unknown }).backendNodeId === "number" ? (evt as { backendNodeId: number }).backendNodeId : undefined;
          resolve({ backendNodeId });
        });
      });
      // Prevent unhandledRejection if click() throws or outlasts chooserPromise's timeout/close.
      chooserPromise.catch(() => {});

      await ctx.withRecordingSuppressed(() =>
        ctx.click({
          selector: params.triggerSelector,
          target: params.triggerTarget,
          frame: params.frame,
          timeoutMs
        })
      );

      const chooser = await chooserPromise;
      if (typeof chooser.backendNodeId !== "number") {
        throw new Error("File chooser opened without a backendNodeId");
      }
      await ctx.send("DOM.setFileInputFiles", {
        backendNodeId: chooser.backendNodeId,
        files
      });
      ctx.recordStep(
        { action: "upload", triggerSelector: params.triggerSelector, triggerTarget: params.triggerTarget, files },
        { refMeta: ctx.getRefMeta(triggerSpec.refId) }
      );
      return {
        ok: true,
        selector: triggerSpec.rawLabel,
        fileCount: files.length,
        viaFileChooser: true
      };
    } finally {
      settled = true;
      if (timer) clearTimeout(timer);
      unsub();
      if (onWsClose) activeWs?.off("close", onWsClose);
      await ctx.send("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => {});
    }
  }

  const { spec, fallbackSemantic } = ctx.buildTargetSpecWithHealing(params.selector, params.target);
  const refMeta = spec.isRef ? ctx.getRefMeta(spec.refId) : undefined;
  const effectiveSessionId = frameCtx.sessionId ?? refMeta?.sessionId;

  // Phase 2.1: Direct backendNodeId upload for AXTree @eN refs without DOM mutation
  if (spec.isRef && typeof refMeta?.backendNodeId === "number") {
    try {
      await ctx.send("DOM.setFileInputFiles", { backendNodeId: refMeta.backendNodeId, files }, 30000, effectiveSessionId);
      ctx.recordStep(
        { action: "upload", selector: params.selector, target: params.target, ...(params.frame !== undefined ? { frame: params.frame } : {}), files },
        { refMeta }
      );
      return {
        ok: true,
        selector: spec.rawLabel,
        fileCount: files.length
      };
    } catch {
      // Fall through to CSS/Runtime lookup if backendNodeId became stale
    }
  }

  let nodeId: number | undefined;
  let documentRequested = false;
  if (spec.cssSelector && frameCtx.executionContextId === undefined) {
    const doc = await ctx.send("DOM.getDocument", { depth: 0 }, 30000, effectiveSessionId);
    documentRequested = true;
    const rootNodeId = doc?.root?.nodeId;
    if (typeof rootNodeId !== "number") {
      throw new Error("Failed to read browser DOM document");
    }
    try {
      const queried = await ctx.send("DOM.querySelector", { nodeId: rootNodeId, selector: spec.cssSelector }, 30000, effectiveSessionId);
      if (typeof queried?.nodeId === "number" && queried.nodeId !== 0) {
        nodeId = queried.nodeId;
      }
    } catch {}
  }

  // Fallback via Runtime.evaluate + DOM.requestNode (supports Shadow DOM, iframes, semantic targets, and stale @eN healing)
  if (!nodeId) {
    if (!documentRequested) {
      await ctx.send("DOM.getDocument", { depth: 0 }, 30000, effectiveSessionId);
      documentRequested = true;
    }
    const evalRes = await ctx.send("Runtime.evaluate", {
      expression: `(() => {
      ${IN_PAGE_FINDER_JS}
      const primarySpec = ${JSON.stringify({ cssSelector: spec.cssSelector, semantic: spec.semantic })};
      const fallbackSpec = ${JSON.stringify(fallbackSemantic ? { semantic: fallbackSemantic } : null)};
      let el = __nomsodFindElement(primarySpec);
      if (!el && fallbackSpec) {
        const healed = __nomsodFindUniqueFallback(fallbackSpec, ${JSON.stringify(spec.rawLabel)});
        if (healed.el) el = healed.el;
      }
      return el;
    })()`,
      returnByValue: false,
      ...evalCtx
    }, 30000, effectiveSessionId);
    const objectId = evalRes?.result?.objectId;
    if (typeof objectId === "string" && objectId) {
      try {
        const req = await ctx.send("DOM.requestNode", { objectId }, 30000, effectiveSessionId);
        if (typeof req?.nodeId === "number" && req.nodeId !== 0) {
          nodeId = req.nodeId;
        }
      } finally {
        await ctx.send("Runtime.releaseObject", { objectId }, 3000, effectiveSessionId).catch(() => {});
      }
    }
  }

  if (!nodeId) {
    throw new Error(
      `File input not found for selector: ${spec.rawLabel}${spec.isRef ? " (ref may be stale after page update; call browser_snapshot again)" : ""}`
    );
  }
  await ctx.send("DOM.setFileInputFiles", { nodeId, files }, 30000, effectiveSessionId);
  ctx.recordStep(
    { action: "upload", selector: params.selector, target: params.target, files },
    { refMeta: ctx.getRefMeta(spec.refId) }
  );
  return {
    ok: true,
    selector: spec.cssSelector ?? spec.rawLabel,
    fileCount: files.length
  };
}

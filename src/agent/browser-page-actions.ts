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
import { asCdpRecord, type CdpEventListener, type CdpSendFn } from "./browser-cdp-types.js";

export interface BrowserPageActionsContext {
  ensureBrowser(): Promise<void>;
  assertNoActiveDialog(): void;
  send: CdpSendFn;
  on(method: string, callback: CdpEventListener): () => void;
  getActiveWs(): WebSocket | null;
  click(params: BrowserClickParams): Promise<unknown>;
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

  const spec = hasSelectorOrTarget
    ? normalizeTargetSpec(params.selector, params.target, resolveBrowserSelector)
    : null;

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
        const requireVisible = ${Boolean(params.visible) ? "true" : "false"};
        const requireHidden = ${Boolean(params.hidden) ? "true" : "false"};
        const wantText = ${JSON.stringify(hasText ? params.text : null)};
        const goneText = ${JSON.stringify(hasTextGone ? params.textGone : null)};
        const urlNeedle = ${JSON.stringify(hasUrlContains ? params.urlContains : null)};

        if (urlNeedle && !location.href.includes(urlNeedle)) return false;

        if (spec) {
          const el = __nomsodFindElement(spec);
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
      const result = await ctx.send("Runtime.evaluate", { expression, returnByValue: true }, 5000);
      domOk = result?.result?.value === true;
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
  if (hasTarget) {
    const { spec } = ctx.buildTargetSpecWithHealing(params.selector, params.target);
    const expr = `
      (function() {
        ${IN_PAGE_FINDER_JS}
        const el = __nomsodFindElement(${JSON.stringify({ cssSelector: spec.cssSelector, semantic: spec.semantic })});
        if (!el) return { ok: false, error: 'Scroll target not found: ' + ${JSON.stringify(spec.rawLabel)} };
        el.scrollBy({ left: ${deltaX}, top: ${deltaY}, behavior: 'instant' });
        return { ok: true };
      })()
    `;
    const res = await ctx.send("Runtime.evaluate", { expression: expr, returnByValue: true });
    const scrollVal = asCdpRecord(res?.result?.value);
    if (!scrollVal.ok) {
      throw new Error(typeof scrollVal.error === "string" ? scrollVal.error : `Failed to scroll target: ${spec.rawLabel}`);
    }
    ctx.recordStep(
      { action: "scroll", selector: params.selector, target: params.target, direction: params.direction, amount, deltaX, deltaY },
      { refMeta: ctx.getRefMeta(spec.refId) }
    );
    return { ok: true, deltaX, deltaY };
  }

  await ctx.send("Runtime.evaluate", {
    expression: `window.scrollBy({ left: ${deltaX}, top: ${deltaY}, behavior: 'instant' })`,
    returnByValue: true
  });
  ctx.recordStep({ action: "scroll", direction: params.direction ?? "down", amount, deltaX, deltaY });
  return { ok: true, deltaX, deltaY };
}

export async function executeBrowserSelectOption(
  params: BrowserSelectParams,
  ctx: BrowserPageActionsContext
): Promise<BrowserSelectResult> {
  await ctx.ensureBrowser();
  ctx.assertNoActiveDialog();
  const { spec, fallbackSemantic } = ctx.buildTargetSpecWithHealing(params.selector, params.target);
  const expr = `
    (function() {
      ${IN_PAGE_FINDER_JS}
      const primarySpec = ${JSON.stringify({ cssSelector: spec.cssSelector, semantic: spec.semantic })};
      const fallbackSpec = ${JSON.stringify(fallbackSemantic ? { semantic: fallbackSemantic } : null)};
      let el = __nomsodFindElement(primarySpec);
      if (!el && fallbackSpec) {
        const healed = __nomsodFindUniqueFallback(fallbackSpec, ${JSON.stringify(spec.rawLabel)});
        if (healed.error) return { ok: false, error: healed.error };
        el = healed.el;
      }
      if (!el || el.tagName.toLowerCase() !== 'select') {
        return { ok: false, error: 'Select element not found: ' + ${JSON.stringify(spec.rawLabel)} };
      }
      const wantVal = ${JSON.stringify(params.value ?? null)};
      const wantLabel = ${JSON.stringify(params.label ?? null)};
      const options = Array.from(el.options || []);
      const match = options.find(opt =>
        (wantVal !== null && opt.value === wantVal) ||
        (wantLabel !== null && (opt.textContent || '').trim() === wantLabel)
      );
      if (!match) {
        return { ok: false, error: 'Option not found in select: ' + ${JSON.stringify(params.value ?? params.label ?? "")} };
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
  const res = await ctx.send("Runtime.evaluate", { expression: expr, returnByValue: true });
  const val = asCdpRecord(res?.result?.value);
  if (!val.ok) {
    throw new Error(typeof val.error === "string" ? val.error : `Failed to select option in ${spec.rawLabel}`);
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

  const { spec } = ctx.buildTargetSpecWithHealing(params.selector, params.target);
  let nodeId: number | undefined;
  let documentRequested = false;
  if (spec.cssSelector) {
    const doc = await ctx.send("DOM.getDocument", { depth: 0 });
    documentRequested = true;
    const rootNodeId = doc?.root?.nodeId;
    if (typeof rootNodeId !== "number") {
      throw new Error("Failed to read browser DOM document");
    }
    try {
      const queried = await ctx.send("DOM.querySelector", { nodeId: rootNodeId, selector: spec.cssSelector });
      if (typeof queried?.nodeId === "number" && queried.nodeId !== 0) {
        nodeId = queried.nodeId;
      }
    } catch {}
  }

  // Fallback via Runtime.evaluate + DOM.requestNode (supports Shadow DOM and semantic targets)
  if (!nodeId) {
    if (!documentRequested) {
      await ctx.send("DOM.getDocument", { depth: 0 });
      documentRequested = true;
    }
    const evalRes = await ctx.send("Runtime.evaluate", {
      expression: `(() => {
      ${IN_PAGE_FINDER_JS}
      return __nomsodFindElement(${JSON.stringify({ cssSelector: spec.cssSelector, semantic: spec.semantic })});
    })()`,
      returnByValue: false
    });
    const objectId = evalRes?.result?.objectId;
    if (typeof objectId === "string" && objectId) {
      try {
        const req = await ctx.send("DOM.requestNode", { objectId });
        if (typeof req?.nodeId === "number" && req.nodeId !== 0) {
          nodeId = req.nodeId;
        }
      } finally {
        await ctx.send("Runtime.releaseObject", { objectId }).catch(() => {});
      }
    }
  }

  if (!nodeId) {
    throw new Error(
      `File input not found for selector: ${spec.rawLabel}${spec.isRef ? " (ref may be stale after page update; call browser_snapshot again)" : ""}`
    );
  }
  await ctx.send("DOM.setFileInputFiles", { nodeId, files });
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

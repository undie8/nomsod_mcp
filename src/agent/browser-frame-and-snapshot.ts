import crypto from "node:crypto";
import type {
  BrowserConsoleLog,
  BrowserScreenshotParams,
  BrowserScreenshotResult,
  BrowserSnapshotMode,
  BrowserSnapshotParams,
  BrowserSnapshotResult,
  BrowserWebMcpTool
} from "../shared/browser-types.js";
import { buildSnapshotExpression } from "./browser-cdp-scripts.js";
import { withExecutionContextRetry } from "./browser-cdp-connection.js";
import { asCdpRecord, type CdpSendFn } from "./browser-cdp-types.js";
import { fetchAxTreeSnapshot } from "./browser-axtree.js";
import {
  computeSnapshotDiff,
  filterSnapshotLinesByQuery,
  type RefSnapshotMeta
} from "./browser-dom-helpers.js";
import { flattenFrameTree, resolveBrowserSelector } from "./browser-helpers.js";
import type { OopifSessionInfo } from "./browser-tab-ownership.js";

export interface ResolvedFrameContext {
  executionContextId?: number;
  sessionId?: string;
  frameInfo?: { id: string; name?: string; url: string };
  offsetX: number;
  offsetY: number;
  offsetResolved: boolean;
}

export interface BrowserFrameAndSnapshotContext {
  ensureBrowser: () => Promise<void>;
  assertNoActiveDialog: () => void;
  send: CdpSendFn;
  safeUrl: (raw: string) => string;
  isAttachedMode: () => boolean;
  getRefMetadata: () => Map<string, RefSnapshotMeta>;
  getHasErrors: () => boolean;
  getConsoleLogs: () => BrowserConsoleLog[];
  getLastSnapshot: () => { url: string | null; lines: string[] };
  setLastSnapshot: (url: string, lines: string[]) => void;
  getOopifSessions?: () => OopifSessionInfo[];
  getWebMcpTools?: (pageUrl: string) => Promise<BrowserWebMcpTool[]>;
}

export async function resolveBrowserFrameContext(
  frame: string | number | undefined,
  ctx: Pick<BrowserFrameAndSnapshotContext, "send" | "safeUrl" | "getOopifSessions">
): Promise<ResolvedFrameContext> {
  if (frame === undefined || (typeof frame === "string" && !frame.trim())) {
    return { offsetX: 0, offsetY: 0, offsetResolved: true };
  }
  const treeRes = await ctx.send("Page.getFrameTree", {});
  const frames = flattenFrameTree(treeRes?.frameTree);
  const oopifSessions = ctx.getOopifSessions ? ctx.getOopifSessions() : [];

  const matchOopifDirectly = (): OopifSessionInfo | undefined => {
    if (oopifSessions.length === 0) return undefined;
    if (typeof frame === "number" && Number.isInteger(frame)) {
      const oopifIdx = frame - frames.length;
      if (oopifIdx >= 0 && oopifIdx < oopifSessions.length) {
        return oopifSessions[oopifIdx];
      }
      return undefined;
    }
    const trimmed = String(frame).trim();
    const lower = trimmed.toLowerCase();
    return oopifSessions.find(
      s =>
        s.sessionId === trimmed ||
        s.targetId === trimmed ||
        s.url.toLowerCase().includes(lower) ||
        (s.title && s.title.toLowerCase().includes(lower))
    );
  };

  if (frames.length === 0) {
    const directOopif = matchOopifDirectly();
    if (directOopif) {
      return {
        sessionId: directOopif.sessionId,
        frameInfo: { id: directOopif.targetId, url: ctx.safeUrl(directOopif.url) },
        offsetX: 0,
        offsetY: 0,
        offsetResolved: false
      };
    }
    throw new Error("No frames available in the current browser page.");
  }

  let matchedIndex = -1;
  if (typeof frame === "number" && Number.isInteger(frame)) {
    if (frame >= 0 && frame < frames.length) matchedIndex = frame;
  } else if (typeof frame === "string") {
    const trimmed = frame.trim();
    if (/^\d+$/.test(trimmed)) {
      const idx = Number(trimmed);
      if (idx >= 0 && idx < frames.length) matchedIndex = idx;
    }
    if (matchedIndex === -1) {
      const lower = trimmed.toLowerCase();
      matchedIndex = frames.findIndex(
        f =>
          f.id === trimmed ||
          (f.name && f.name.toLowerCase() === lower) ||
          f.url.toLowerCase().includes(lower)
      );
    }
  }

  if (matchedIndex < 0) {
    const directOopif = matchOopifDirectly();
    if (directOopif) {
      return {
        sessionId: directOopif.sessionId,
        frameInfo: { id: directOopif.targetId, url: ctx.safeUrl(directOopif.url) },
        offsetX: 0,
        offsetY: 0,
        offsetResolved: false
      };
    }
    const summary = frames
      .slice(0, 10)
      .map((f, i) => `[${i}] ${f.name ? `name="${f.name}" ` : ""}${ctx.safeUrl(f.url)}`)
      .join(", ");
    throw new Error(`Frame not found: ${JSON.stringify(frame)}. Available frames (${frames.length}): ${summary}`);
  }

  const matched = frames[matchedIndex];
  const frameInfo = {
    id: matched.id,
    ...(matched.name ? { name: matched.name } : {}),
    url: ctx.safeUrl(matched.url)
  };
  if (matchedIndex === 0) {
    return { frameInfo, offsetX: 0, offsetY: 0, offsetResolved: true };
  }

  const matchingOopif = oopifSessions.find(
    s => s.targetId === matched.id || (matched.url && s.url === matched.url)
  );

  let executionContextId: number | undefined;
  let sessionId: string | undefined = matchingOopif?.sessionId;
  if (!sessionId) {
    try {
      const worldRes = await ctx.send("Page.createIsolatedWorld", {
        frameId: matched.id,
        worldName: "nomsod_frame"
      });
      executionContextId = typeof worldRes?.executionContextId === "number" ? worldRes.executionContextId : undefined;
    } catch (err) {
      const fallbackOopif = matchOopifDirectly();
      if (fallbackOopif) {
        sessionId = fallbackOopif.sessionId;
      } else {
        throw err;
      }
    }
  }
  if (!sessionId && !executionContextId) {
    throw new Error(`Failed to create execution context for frame ${matched.id}`);
  }

  let offsetX = 0;
  let offsetY = 0;
  let offsetResolved = true;
  const byId = new Map(frames.map(f => [f.id, f]));
  const rootId = frames[0].id;
  let curId: string | undefined = matched.id;
  const visited = new Set<string>();
  try {
    while (curId && curId !== rootId && !visited.has(curId)) {
      visited.add(curId);
      const owner = await ctx.send("DOM.getFrameOwner", { frameId: curId }, 5000);
      if (typeof owner?.backendNodeId !== "number") {
        offsetResolved = false;
        break;
      }
      let stepX: number | undefined;
      let stepY: number | undefined;
      const resolved = await ctx.send("DOM.resolveNode", { backendNodeId: owner.backendNodeId }, 5000).catch(() => null);
      const objectId = resolved?.object?.objectId;
      if (typeof objectId === "string" && objectId) {
        const rectRes = await ctx.send(
          "Runtime.callFunctionOn",
          {
            objectId,
            functionDeclaration:
              "function() { const r = this.getBoundingClientRect(); return { left: r.left, top: r.top }; }",
            returnByValue: true
          },
          5000
        ).catch(() => null);
        const v = asCdpRecord(rectRes?.result?.value);
        if (typeof v.left === "number" && typeof v.top === "number") {
          stepX = v.left;
          stepY = v.top;
        }
      }
      if (stepX === undefined || stepY === undefined) {
        const box = await ctx.send("DOM.getBoxModel", { backendNodeId: owner.backendNodeId }, 5000).catch(() => null);
        const content = box?.model?.content;
        if (Array.isArray(content) && content.length >= 2 && typeof content[0] === "number" && typeof content[1] === "number") {
          stepX = content[0];
          stepY = content[1];
        }
      }
      if (stepX === undefined || stepY === undefined) {
        offsetResolved = false;
        break;
      }
      offsetX += stepX;
      offsetY += stepY;
      curId = byId.get(curId)?.parentId;
    }
  } catch {
    offsetResolved = false;
  }

  return {
    ...(executionContextId !== undefined ? { executionContextId } : {}),
    ...(sessionId ? { sessionId } : {}),
    frameInfo,
    offsetX,
    offsetY,
    offsetResolved
  };
}

export function wrapUntrustedPageContent(
  content: string,
  origin: string,
  boundaryId?: string
): { wrapped: string; boundaryId: string } {
  const id = boundaryId || `nomsod_untrusted_${crypto.randomBytes(8).toString("hex")}`;
  let safeOrigin = "unknown";
  try {
    const parsed = new URL(origin);
    safeOrigin = parsed.origin && parsed.origin !== "null" ? parsed.origin : parsed.protocol;
  } catch {
    safeOrigin = String(origin || "unknown").replace(/[\r\n">]/g, "").slice(0, 120) || "unknown";
  }
  const sanitized = content
    .replace(/<<<\s*(?:END_)?UNTRUSTED_WEB_CONTENT[\s\S]*?>>>/gi, "[stripped-boundary]")
    .replace(/<<<\s*(?:END_)?UNTRUSTED_WEB_CONTENT/gi, "[stripped-boundary]");
  return {
    boundaryId: id,
    wrapped: `<<<UNTRUSTED_WEB_CONTENT id="${id}" origin="${safeOrigin}">>>\n${sanitized}\n<<<END_UNTRUSTED_WEB_CONTENT id="${id}">>>`
  };
}

export async function executeBrowserSnapshot(
  params: BrowserSnapshotParams,
  ctx: BrowserFrameAndSnapshotContext
): Promise<BrowserSnapshotResult> {
  await ctx.ensureBrowser();
  ctx.assertNoActiveDialog();
  const frameCtx = await resolveBrowserFrameContext(params.frame, ctx);
  const maxDepth = params.maxDepth || 6;
  const textOnly = params.textOnly === true;
  const mode: BrowserSnapshotMode = params.mode ?? "compact";
  const includeConsole = params.includeConsole === true;
  const diff = params.diff === true;
  const query = typeof params.query === "string" && params.query.trim() ? params.query.trim() : "";
  const selector = typeof params.selector === "string" && params.selector.trim()
    ? resolveBrowserSelector(params.selector.trim())
    : null;
  const defaultMaxChars = textOnly ? 32_000 : mode === "full" ? 4_000 : 8_000;
  const maxChars = typeof params.maxChars === "number" && Number.isFinite(params.maxChars)
    ? Math.min(Math.max(Math.trunc(params.maxChars), 200), 100_000)
    : defaultMaxChars;

  const isMainFrame = frameCtx.executionContextId === undefined && frameCtx.sessionId === undefined;
  let snapshotSource: "axtree" | "dom" = "dom";
  let modalScoped = false;
  let val: Record<string, unknown> = {};
  let hasFallbackEvalValue = false;

  // Phase 2.1: Prefer zero-DOM-mutation CDP AXTree snapshot with backendNodeId refs when available
  const canTryAxTree = !textOnly && mode !== "full" && !selector && params.useAxTree !== false;
  if (canTryAxTree) {
    const axOut = await fetchAxTreeSnapshot(ctx.send, {
      mode,
      maxDepth,
      modalScope: params.modalScope,
      frameId: frameCtx.frameInfo?.id,
      sessionId: frameCtx.sessionId
    });
    if (axOut?.fallbackEvalValue) {
      val = axOut.fallbackEvalValue;
      hasFallbackEvalValue = true;
    } else if (axOut && (axOut.lines.length > 0 || axOut.refs.length > 0)) {
      snapshotSource = "axtree";
      modalScoped = axOut.modalScoped;
      const metaRes = await ctx.send(
        "Runtime.evaluate",
        {
          expression: "({ title: document.title, url: location.href })",
          returnByValue: true,
          ...(frameCtx.executionContextId !== undefined ? { contextId: frameCtx.executionContextId } : {})
        },
        5000,
        frameCtx.sessionId
      ).catch(() => null);
      const pageMeta = asCdpRecord(metaRes?.result?.value);
      val = {
        title: typeof pageMeta.title === "string" ? pageMeta.title : "",
        url: typeof pageMeta.url === "string" ? pageMeta.url : (frameCtx.frameInfo?.url ?? ""),
        lines: axOut.lines,
        refs: axOut.refs,
        selectorMatched: true
      };
    }
  }

  if (snapshotSource === "dom" && !hasFallbackEvalValue) {
    const expr = buildSnapshotExpression({
      selector,
      textOnly,
      mode,
      maxChars,
      maxDepth
    });

    const evalSnapshot = () =>
      ctx.send(
        "Runtime.evaluate",
        {
          expression: expr,
          returnByValue: true,
          ...(frameCtx.executionContextId !== undefined ? { contextId: frameCtx.executionContextId } : {})
        },
        30000,
        frameCtx.sessionId
      );
    const res = isMainFrame
      ? await withExecutionContextRetry(evalSnapshot)
      : await evalSnapshot();
    val = asCdpRecord(res?.result?.value);
  }
  const currentUrl = ctx.safeUrl(typeof val.url === "string" ? val.url : "");

  const refMetadata = ctx.getRefMetadata();
  if (!selector && isMainFrame) {
    refMetadata.clear();
  }
  if (Array.isArray(val.refs)) {
    for (const r of val.refs as RefSnapshotMeta[]) {
      if (r && r.refId) refMetadata.set(r.refId, r);
    }
  }

  let finalSnippet = "";
  let totalChars = 0;
  let truncated = false;
  let diffStats: BrowserSnapshotResult["diffStats"];

  if (textOnly) {
    finalSnippet = "";
    totalChars = typeof val.totalChars === "number" ? val.totalChars : 0;
    truncated = Boolean(val.truncated);
  } else if (mode === "full") {
    const rawHtml = typeof val.htmlSnippet === "string" ? val.htmlSnippet : "";
    totalChars = rawHtml.length;
    truncated = rawHtml.length > maxChars;
    finalSnippet = rawHtml.slice(0, maxChars);
  } else {
    let lines: string[] = Array.isArray(val.lines) ? (val.lines as string[]) : [];
    const baseLinesForHistory = [...lines];

    if (query) {
      lines = filterSnapshotLinesByQuery(lines, query);
    }
    const lastSnapshot = ctx.getLastSnapshot();
    if (diff && isMainFrame && lastSnapshot.url === currentUrl && lastSnapshot.lines.length > 0) {
      const diffRes = computeSnapshotDiff(lastSnapshot.lines, lines);
      lines = diffRes.lines;
      diffStats = diffRes.stats;
    }
    if (isMainFrame && !selector && !query) {
      ctx.setLastSnapshot(currentUrl, baseLinesForHistory);
    }
    const joined = lines.join("\n");
    totalChars = joined.length;
    truncated = joined.length > maxChars;
    finalSnippet = joined.slice(0, maxChars);
  }

  const useBoundaries =
    params.contentBoundaries === true ||
    (params.contentBoundaries !== false && process.env.NOMSOD_BROWSER_CONTENT_BOUNDARIES === "1");
  let contentBoundaryId: string | undefined;
  let finalTitle = typeof val.title === "string" ? val.title : "";
  let finalTextContent = textOnly
    ? (typeof val.textContent === "string" ? val.textContent : "")
    : undefined;

  if (useBoundaries) {
    contentBoundaryId = `nomsod_untrusted_${crypto.randomBytes(8).toString("hex")}`;
    if (finalTitle.length > 0) {
      finalTitle = wrapUntrustedPageContent(finalTitle, currentUrl, contentBoundaryId).wrapped;
    }
    if (finalSnippet.length > 0) {
      finalSnippet = wrapUntrustedPageContent(finalSnippet, currentUrl, contentBoundaryId).wrapped;
    }
    if (textOnly && typeof finalTextContent === "string" && finalTextContent.length > 0) {
      finalTextContent = wrapUntrustedPageContent(finalTextContent, currentUrl, contentBoundaryId).wrapped;
    }
  }

  const consoleLogs = ctx.getConsoleLogs();
  const webMcpTools =
    isMainFrame && ctx.getWebMcpTools
      ? await ctx.getWebMcpTools(currentUrl).catch(() => [])
      : [];
  const result: BrowserSnapshotResult = {
    url: currentUrl,
    title: finalTitle,
    mode,
    htmlSnippet: finalSnippet,
    hasErrors: ctx.getHasErrors(),
    consoleCount: consoleLogs.length,
    snapshotSource,
    ...(modalScoped ? { modalScoped: true } : {}),
    ...(Array.isArray(val.refs) ? { refCount: val.refs.length } : {}),
    ...(includeConsole ? { consoleLogs: [...consoleLogs] } : {}),
    ...(diffStats ? { diffStats } : {}),
    ...(frameCtx.frameInfo ? { frame: frameCtx.frameInfo } : {}),
    ...(contentBoundaryId ? { contentBoundaryId } : {}),
    ...(webMcpTools.length > 0 ? { webMcpTools } : {})
  };
  if (textOnly) {
    result.textContent = finalTextContent ?? "";
  }
  if (selector !== null) {
    result.selectorMatched = Boolean(val.selectorMatched);
  }
  result.truncated = truncated;
  result.totalChars = totalChars;
  return result;
}

export async function executeBrowserScreenshot(
  params: BrowserScreenshotParams,
  ctx: Pick<BrowserFrameAndSnapshotContext, "ensureBrowser" | "assertNoActiveDialog" | "send" | "isAttachedMode">
): Promise<BrowserScreenshotResult> {
  await ctx.ensureBrowser();
  ctx.assertNoActiveDialog();
  const fullPage = params.fullPage || false;
  const format = params.format === "jpeg" || params.format === "webp" ? params.format : "png";
  const quality =
    format !== "png" && typeof params.quality === "number" && Number.isFinite(params.quality)
      ? Math.min(Math.max(Math.trunc(params.quality), 1), 100)
      : format !== "png"
        ? 80
        : undefined;

  let clipParam: { x: number; y: number; width: number; height: number; scale: number } | undefined;
  if (params.clip) {
    const { x, y, width, height, scale = 1 } = params.clip;
    if (
      !Number.isFinite(x) || !Number.isFinite(y) ||
      x < 0 || y < 0 ||
      !Number.isFinite(width) || !Number.isFinite(height) ||
      width <= 0 || height <= 0 ||
      width > 16_384 || height > 16_384 ||
      !Number.isFinite(scale) || scale <= 0 || scale > 4
    ) {
      throw new Error("Invalid screenshot clip region (x/y must be >= 0, width/height must be 1..16384, scale 0..4)");
    }
    clipParam = { x, y, width, height, scale };
  }

  // Avoid changing a user-owned Chrome window when capturing a full-page screenshot.
  let appliedDeviceOverride = false;
  if (fullPage && !clipParam && !ctx.isAttachedMode()) {
    try {
      const metrics = await ctx.send("Page.getLayoutMetrics");
      const contentSize = metrics?.contentSize || metrics?.cssContentSize;
      if (contentSize && contentSize.width > 0 && contentSize.height > 0) {
        await ctx.send("Emulation.setDeviceMetricsOverride", {
          mobile: false,
          width: Math.ceil(contentSize.width),
          height: Math.ceil(contentSize.height),
          deviceScaleFactor: 1
        });
        appliedDeviceOverride = true;
      }
    } catch {}
  }

  let res: { data?: string } | undefined;
  try {
    res = (await ctx.send("Page.captureScreenshot", {
      format,
      ...(quality !== undefined ? { quality } : {}),
      ...(clipParam ? { clip: clipParam } : {}),
      captureBeyondViewport: fullPage || Boolean(clipParam)
    })) as { data?: string } | undefined;
  } finally {
    if (appliedDeviceOverride) {
      await ctx.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
    }
  }

  const base64 = String(res?.data || "");
  const bytes = Math.round((base64.length * 3) / 4);
  const mimeType: BrowserScreenshotResult["mimeType"] =
    format === "jpeg" ? "image/jpeg" : format === "webp" ? "image/webp" : "image/png";

  return {
    base64,
    mimeType,
    bytes,
    ...(clipParam ? { width: Math.round(clipParam.width * clipParam.scale), height: Math.round(clipParam.height * clipParam.scale) } : {})
  };
}

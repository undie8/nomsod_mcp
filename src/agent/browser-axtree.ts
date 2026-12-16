import type { BrowserHighlightParams, BrowserSnapshotMode } from "../shared/browser-types.js";
import { asCdpRecord, type CdpRecord, type CdpSendFn } from "./browser-cdp-types.js";
import type { RefSnapshotMeta } from "./browser-dom-helpers.js";

export interface CdpAxValue {
  type?: string;
  value?: unknown;
}

export interface CdpAxProperty {
  name?: string;
  value?: CdpAxValue;
}

export interface CdpAxNode {
  nodeId: string;
  ignored?: boolean;
  role?: CdpAxValue;
  name?: CdpAxValue;
  description?: CdpAxValue;
  value?: CdpAxValue;
  properties?: CdpAxProperty[];
  childIds?: string[];
  backendDOMNodeId?: number;
  frameId?: string;
}

export interface AxTreeSnapshotOutput {
  lines: string[];
  refs: RefSnapshotMeta[];
  modalScoped: boolean;
  /** Entries needing read-only DOM hint enrichment (unnamed, duplicate, or image-only). */
  hintCandidates?: Array<{ lineIdx: number; backendNodeId: number; refIdx: number; suffix: string; baseMeta: string[] }>;
  /** Set when a mocked CDP send ignores method and returns a Runtime.evaluate DOM snapshot payload directly. */
  fallbackEvalValue?: Record<string, unknown>;
}

const INTERACTIVE_AX_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "slider",
  "spinbutton",
  "treeitem",
  "menubar"
]);

const CONTAINER_CONTEXT_ROLES = new Set([
  "dialog",
  "alertdialog",
  "row",
  "listitem",
  "region",
  "form",
  "navigation",
  "article",
  "main",
  "complementary",
  "table",
  "group"
]);

function axString(val?: CdpAxValue): string {
  if (!val || val.value === undefined || val.value === null) return "";
  return String(val.value).replace(/\s+/g, " ").trim();
}

function getAxProp(node: CdpAxNode, propName: string): unknown {
  if (!Array.isArray(node.properties)) return undefined;
  const hit = node.properties.find(p => p?.name === propName);
  return hit?.value?.value;
}

function isModalDialogNode(node: CdpAxNode): boolean {
  if (node.ignored) return false;
  const role = axString(node.role).toLowerCase();
  if (role !== "dialog" && role !== "alertdialog") return false;
  return getAxProp(node, "modal") === true;
}

export function parseRawAxNodes(raw: unknown): CdpAxNode[] {
  if (!Array.isArray(raw)) return [];
  const out: CdpAxNode[] = [];
  for (const item of raw) {
    const rec = asCdpRecord(item);
    if (typeof rec.nodeId !== "string" && typeof rec.nodeId !== "number") continue;
    out.push({
      nodeId: String(rec.nodeId),
      ignored: rec.ignored === true,
      role: rec.role && typeof rec.role === "object" ? (rec.role as CdpAxValue) : undefined,
      name: rec.name && typeof rec.name === "object" ? (rec.name as CdpAxValue) : undefined,
      description: rec.description && typeof rec.description === "object" ? (rec.description as CdpAxValue) : undefined,
      value: rec.value && typeof rec.value === "object" ? (rec.value as CdpAxValue) : undefined,
      properties: Array.isArray(rec.properties) ? (rec.properties as CdpAxProperty[]) : undefined,
      childIds: Array.isArray(rec.childIds) ? rec.childIds.map(String) : undefined,
      backendDOMNodeId: typeof rec.backendDOMNodeId === "number" ? rec.backendDOMNodeId : undefined,
      frameId: typeof rec.frameId === "string" ? rec.frameId : undefined
    });
  }
  return out;
}

export function buildAxTreeSnapshot(
  nodes: CdpAxNode[],
  options: {
    mode: BrowserSnapshotMode;
    maxDepth: number;
    modalScope?: boolean;
    frameId?: string;
    sessionId?: string;
    startRefCounter?: number;
  }
): AxTreeSnapshotOutput {
  if (nodes.length === 0) {
    return { lines: [], refs: [], modalScoped: false };
  }

  const byId = new Map<string, CdpAxNode>();
  const parentById = new Map<string, string>();
  for (const node of nodes) {
    byId.set(node.nodeId, node);
  }
  for (const node of nodes) {
    if (Array.isArray(node.childIds)) {
      for (const cid of node.childIds) {
        if (!parentById.has(cid)) {
          parentById.set(cid, node.nodeId);
        }
      }
    }
  }

  let rootNode: CdpAxNode = nodes[0];
  let modalScoped = false;
  if (options.modalScope !== false) {
    const modals = nodes.filter(isModalDialogNode);
    if (modals.length > 0) {
      rootNode = modals[modals.length - 1];
      modalScoped = true;
    }
  }

  const lines: string[] = [];
  const refs: RefSnapshotMeta[] = [];
  let refCounter = options.startRefCounter ?? 0;

  interface EmittedEntry {
    lineIdx: number;
    meta: string[];
    suffix: string;
    role: string;
    name: string;
    node: CdpAxNode;
    refEntry: RefSnapshotMeta;
  }
  const interactiveEntries: EmittedEntry[] = [];
  const visited = new Set<string>();
  const maxSemanticDepth = options.maxDepth + 8;

  const findContainerContext = (nodeId: string, ownName: string): string => {
    let cur = parentById.get(nodeId);
    let hops = 0;
    while (cur && hops < 12) {
      hops += 1;
      const ancestor = byId.get(cur);
      if (ancestor && !ancestor.ignored) {
        const aRole = axString(ancestor.role).toLowerCase();
        if (CONTAINER_CONTEXT_ROLES.has(aRole)) {
          const aName = axString(ancestor.name).slice(0, 36);
          if (aName && aName.toLowerCase() !== ownName.toLowerCase()) {
            return aName;
          }
        }
      }
      cur = parentById.get(cur);
    }
    return "";
  };

  const walk = (nodeId: string, semanticDepth: number, rawDepth: number, skipTextOfName?: string): void => {
    if (visited.has(nodeId) || semanticDepth > maxSemanticDepth || rawDepth > 80 || lines.length >= 600) {
      return;
    }
    visited.add(nodeId);
    const node = byId.get(nodeId);
    if (!node) return;

    const role = axString(node.role);
    const roleLower = role.toLowerCase();
    const name = axString(node.name).slice(0, 140);
    const description = axString(node.description).slice(0, 80);

    if (node.ignored) {
      for (const cid of node.childIds ?? []) {
        walk(cid, semanticDepth, rawDepth + 1, skipTextOfName);
      }
      return;
    }

    if (roleLower === "inlinetextbox") return;

    let emitted = false;
    let nextSkipName = skipTextOfName;

    if (INTERACTIVE_AX_ROLES.has(roleLower)) {
      const refId = `e${++refCounter}`;
      const disabled = getAxProp(node, "disabled") === true;
      const checkedRaw = getAxProp(node, "checked");
      const checked = checkedRaw === true || checkedRaw === "true";
      const expanded = getAxProp(node, "expanded");
      const focused = getAxProp(node, "focused") === true;
      const placeholder = typeof getAxProp(node, "placeholder") === "string"
        ? String(getAxProp(node, "placeholder")).trim().slice(0, 60)
        : "";

      const refEntry: RefSnapshotMeta = {
        refId,
        role: roleLower,
        name,
        placeholder,
        ...(typeof node.backendDOMNodeId === "number" ? { backendNodeId: node.backendDOMNodeId } : {}),
        ...(node.frameId || options.frameId ? { frameId: node.frameId ?? options.frameId } : {}),
        ...(options.sessionId ? { sessionId: options.sessionId } : {})
      };
      refs.push(refEntry);

      const meta: string[] = [`@${refId}`, roleLower];
      if (placeholder) meta.push(`placeholder="${placeholder}"`);
      if (disabled) meta.push("disabled");
      if (checked) meta.push("checked");
      if (expanded === true) meta.push("expanded");
      if (focused) meta.push("focused");
      const suffix = name ? ` ${name}` : "";
      const lineIdx = lines.length;
      lines.push(`[${meta.join(" ")}]${suffix}`);
      interactiveEntries.push({
        lineIdx,
        meta,
        suffix,
        role: roleLower,
        name,
        node,
        refEntry
      });
      emitted = true;
      nextSkipName = name || skipTextOfName;

      if (options.mode === "interactive" && (roleLower === "button" || roleLower === "link" || roleLower === "textbox")) {
        return;
      }
    } else if (options.mode === "compact") {
      if (roleLower === "heading" && name) {
        const level = typeof getAxProp(node, "level") === "number" ? Number(getAxProp(node, "level")) : 0;
        const tag = level >= 1 && level <= 6 ? `h${level}` : "heading";
        lines.push(`[${tag}] ${name}`);
        return;
      }
      if (roleLower === "statictext" && name) {
        if (!skipTextOfName || !skipTextOfName.includes(name)) {
          lines.push(name);
          emitted = true;
        }
        return;
      }
      if ((roleLower === "dialog" || roleLower === "alertdialog") && name) {
        const modalTag = getAxProp(node, "modal") === true ? " modal" : "";
        lines.push(`[${roleLower}${modalTag}] ${name}`);
        emitted = true;
      }
    }

    const nextDepth = emitted ? semanticDepth + 1 : semanticDepth;
    for (const cid of node.childIds ?? []) {
      walk(cid, nextDepth, rawDepth + 1, nextSkipName);
    }
    if (description && interactiveEntries.length > 0) {
      // Handled in post-pass when disambiguation is needed
    }
  };

  walk(rootNode.nodeId, 0, 0);

  // Disambiguate unnamed, duplicate, or image-only interactive elements
  const counts = new Map<string, number>();
  for (const entry of interactiveEntries) {
    const key = `${entry.role}\0${entry.name.trim().toLowerCase()}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const hasImageOnlyChild = (node: CdpAxNode): boolean => {
    const kids = (node.childIds ?? []).map(cid => byId.get(cid)).filter((c): c is CdpAxNode => Boolean(c && !c.ignored));
    return kids.length > 0 && kids.every(c => axString(c.role).toLowerCase() === "image");
  };
  const hintCandidates: NonNullable<AxTreeSnapshotOutput["hintCandidates"]> = [];
  for (let i = 0; i < interactiveEntries.length; i++) {
    const entry = interactiveEntries[i];
    const key = `${entry.role}\0${entry.name.trim().toLowerCase()}`;
    const needsHint = !entry.name.trim() || (counts.get(key) ?? 0) > 1 || hasImageOnlyChild(entry.node);
    if (needsHint) {
      if (typeof entry.refEntry.backendNodeId === "number") {
        hintCandidates.push({
          lineIdx: entry.lineIdx,
          backendNodeId: entry.refEntry.backendNodeId,
          refIdx: i,
          suffix: entry.suffix,
          baseMeta: [...entry.meta]
        });
      }
      const parts: string[] = [];
      const desc = axString(entry.node.description).replace(/"/g, "'").slice(0, 40);
      if (desc && desc.toLowerCase() !== entry.name.toLowerCase()) {
        parts.push(`desc:${desc}`);
      }
      const ctxLabel = findContainerContext(entry.node.nodeId, entry.name).replace(/"/g, "'");
      if (ctxLabel) {
        parts.push(`in:${ctxLabel}`);
      }
      if (parts.length > 0) {
        const hint = parts.join("; ").slice(0, 100);
        entry.meta.push(`hint="${hint}"`);
        lines[entry.lineIdx] = `[${entry.meta.join(" ")}]${entry.suffix}`;
        entry.refEntry.hint = hint;
      }
    }
  }

  return { lines, refs, modalScoped, ...(hintCandidates.length > 0 ? { hintCandidates } : {}) };
}

const READONLY_HINT_FN = `function() {
  const el = this;
  if (!el || el.nodeType !== 1) return "";
  const parts = [];
  const tid = el.getAttribute("data-testid") || el.getAttribute("data-test") || el.getAttribute("data-cy") || "";
  if (tid) parts.push("data-testid:" + tid.slice(0, 40));
  const svg = el.querySelector("svg");
  if (svg) {
    const cls = typeof svg.className === "string" ? svg.className : (svg.className && svg.className.baseVal) || "";
    const m = cls.match(/(?:lucide|icon|fa|bi|heroicon)-([a-z0-9-]+)/i);
    if (m) parts.push("icon:" + m[1].slice(0, 30));
  }
  const img = el.querySelector("img");
  if (img) {
    const alt = (img.getAttribute("alt") || "").trim();
    if (alt) parts.push("img:" + alt.slice(0, 40));
  }
  const row = el.closest("tr, li, [role='row'], [role='listitem']");
  if (row) {
    const ownText = (el.innerText || el.textContent || "").trim();
    const cell = row.querySelector("td, th") || row;
    const ctx = ((cell.innerText || cell.textContent || "").replace(/\\s+/g, " ").trim());
    if (ctx && ctx !== ownText) parts.push("in:" + ctx.slice(0, 36));
  }
  return parts.join("; ").replace(/"/g, "'").slice(0, 100);
}`;

async function enrichAxTreeHintsReadOnly(
  output: AxTreeSnapshotOutput,
  send: CdpSendFn,
  sessionId?: string
): Promise<void> {
  const candidates = output.hintCandidates;
  if (!candidates || candidates.length === 0) return;
  for (const cand of candidates.slice(0, 20)) {
    let objectId: string | undefined;
    try {
      const resolved = await send("DOM.resolveNode", { backendNodeId: cand.backendNodeId }, 3000, sessionId);
      objectId = typeof resolved?.object?.objectId === "string" ? resolved.object.objectId : undefined;
      if (!objectId) continue;
      const res = await send(
        "Runtime.callFunctionOn",
        { objectId, functionDeclaration: READONLY_HINT_FN, returnByValue: true },
        3000,
        sessionId
      );
      const domHint = typeof res?.result?.value === "string" ? res.result.value.trim() : "";
      if (domHint) {
        const metaWithHint = [...cand.baseMeta, `hint="${domHint}"`];
        output.lines[cand.lineIdx] = `[${metaWithHint.join(" ")}]${cand.suffix}`;
        if (output.refs[cand.refIdx]) {
          output.refs[cand.refIdx].hint = domHint;
        }
      }
    } catch {
      // Best-effort read-only hint enrichment
    } finally {
      if (objectId) {
        await send("Runtime.releaseObject", { objectId }, 2000, sessionId).catch(() => {});
      }
    }
  }
}

export async function fetchAxTreeSnapshot(
  send: CdpSendFn,
  options: {
    mode: BrowserSnapshotMode;
    maxDepth: number;
    modalScope?: boolean;
    frameId?: string;
    sessionId?: string;
  }
): Promise<AxTreeSnapshotOutput | null> {
  try {
    const axRes = await send(
      "Accessibility.getFullAXTree",
      options.frameId ? { frameId: options.frameId } : {},
      10000,
      options.sessionId
    );
    const nodes = parseRawAxNodes(axRes?.nodes);
    if (nodes.length === 0) {
      const maybeEvalVal = asCdpRecord(axRes?.result?.value);
      if (Array.isArray(maybeEvalVal.lines)) {
        return { lines: [], refs: [], modalScoped: false, fallbackEvalValue: maybeEvalVal };
      }
      return null;
    }
    const output = buildAxTreeSnapshot(nodes, options);
    await enrichAxTreeHintsReadOnly(output, send, options.sessionId);
    return output;
  } catch {
    return null;
  }
}

export interface ResolvedBackendNodeBox {
  objectId?: string;
  x: number;
  y: number;
  rect: { x: number; y: number; width: number; height: number };
}

export async function resolveBackendNodeForInteraction(
  backendNodeId: number,
  send: CdpSendFn,
  sessionId?: string
): Promise<ResolvedBackendNodeBox | null> {
  try {
    await send("DOM.scrollIntoViewIfNeeded", { backendNodeId }, 5000, sessionId).catch(() => {});
    const resolved = await send("DOM.resolveNode", { backendNodeId }, 5000, sessionId).catch(() => null);
    const objectId = typeof resolved?.object?.objectId === "string" ? resolved.object.objectId : undefined;

    const boxRes = await send("DOM.getBoxModel", { backendNodeId }, 5000, sessionId).catch(() => null);
    const quad = boxRes?.model?.content;
    if (Array.isArray(quad) && quad.length >= 8) {
      const xs = [quad[0], quad[2], quad[4], quad[6]].filter((n): n is number => typeof n === "number");
      const ys = [quad[1], quad[3], quad[5], quad[7]].filter((n): n is number => typeof n === "number");
      if (xs.length === 4 && ys.length === 4) {
        const minX = Math.min(...xs);
        const maxX = Math.max(...xs);
        const minY = Math.min(...ys);
        const maxY = Math.max(...ys);
        const width = maxX - minX;
        const height = maxY - minY;
        if (width > 0 && height > 0) {
          return {
            objectId,
            x: minX + width / 2,
            y: minY + height / 2,
            rect: { x: minX, y: minY, width, height }
          };
        }
      }
    }

    if (objectId) {
      const rectRes = await send(
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration:
            "function() { if (this.scrollIntoView) this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); const r = this.getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; }",
          returnByValue: true
        },
        5000,
        sessionId
      ).catch(() => null);
      const r = asCdpRecord(rectRes?.result?.value);
      if (
        typeof r.x === "number" &&
        typeof r.y === "number" &&
        typeof r.width === "number" &&
        typeof r.height === "number" &&
        r.width > 0 &&
        r.height > 0
      ) {
        return {
          objectId,
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
          rect: { x: r.x, y: r.y, width: r.width, height: r.height }
        };
      }
      await send("Runtime.releaseObject", { objectId }, 3000, sessionId).catch(() => {});
    }
    return null;
  } catch {
    return null;
  }
}

let activeHighlightTimer: NodeJS.Timeout | null = null;

export function clearPendingHighlightTimer(): void {
  if (activeHighlightTimer) {
    clearTimeout(activeHighlightTimer);
    activeHighlightTimer = null;
  }
}

export async function highlightBackendNodeViaOverlay(
  params: BrowserHighlightParams & { sessionId?: string },
  send: CdpSendFn
): Promise<{ ok: boolean; backendNodeId: number; highlighted: boolean }> {
  const backendNodeId = params.backendNodeId;
  if (typeof backendNodeId !== "number" || !Number.isInteger(backendNodeId) || backendNodeId <= 0) {
    throw new Error("highlightBackendNodeViaOverlay requires a positive integer backendNodeId");
  }
  clearPendingHighlightTimer();
  await send("Overlay.enable", {}, 5000, params.sessionId).catch(() => {});
  const color = params.color ?? { r: 66, g: 133, b: 244, a: 0.35 };
  const highlightConfig: CdpRecord = {
    showInfo: true,
    showStyles: false,
    contentColor: {
      r: color.r,
      g: color.g,
      b: color.b,
      a: color.a ?? 0.35
    },
    borderColor: {
      r: color.r,
      g: color.g,
      b: color.b,
      a: 0.9
    }
  };
  await send(
    "Overlay.highlightNode",
    { backendNodeId, highlightConfig },
    5000,
    params.sessionId
  );

  if (typeof params.durationMs === "number" && params.durationMs > 0) {
    const clamped = Math.min(Math.max(Math.trunc(params.durationMs), 50), 30_000);
    const timer = setTimeout(() => {
      if (activeHighlightTimer === timer) {
        activeHighlightTimer = null;
      }
      void send("Overlay.hideHighlight", {}, 3000, params.sessionId).catch(() => {});
    }, clamped);
    timer.unref();
    activeHighlightTimer = timer;
  }

  return { ok: true, backendNodeId, highlighted: true };
}

export async function hideOverlayHighlight(send: CdpSendFn, sessionId?: string): Promise<void> {
  clearPendingHighlightTimer();
  await send("Overlay.hideHighlight", {}, 3000, sessionId).catch(() => {});
}

export const AX_CLICK_PROBE_FN = `function(force, rawLabel) {
  if (!this || !this.isConnected) return { stale: true };
  const describeEl = (node) => {
    if (!node || node.nodeType !== 1) return '<unknown>';
    const tag = node.tagName.toLowerCase();
    const id = node.id ? '#' + node.id : '';
    const rawCls = typeof node.className === 'string'
      ? node.className
      : (node.getAttribute ? (node.getAttribute('class') || '') : '');
    const cls = rawCls.trim() ? '.' + rawCls.trim().split(/\\s+/).slice(0, 2).join('.') : '';
    return '<' + tag + id + cls + '>';
  };
  const isRelated = (a, b) => {
    if (!a || !b) return false;
    if (a === b) return true;
    try {
      if (a.contains(b) || b.contains(a)) return true;
      const aLbl = a.closest && a.closest('label');
      if (aLbl && aLbl.control === b) return true;
      const bLbl = b.closest && b.closest('label');
      if (bLbl && bLbl.control === a) return true;
    } catch {}
    const isShadowAncestor = (ancestor, node) => {
      let cur = node;
      for (let depth = 0; cur && depth < 16; depth++) {
        if (cur === ancestor) return true;
        const root = cur.getRootNode ? cur.getRootNode() : null;
        if (root && root.host && cur === root) cur = root.host;
        else if (cur.parentNode) cur = cur.parentNode;
        else if (root && root.host) cur = root.host;
        else break;
      }
      return false;
    };
    return isShadowAncestor(a, b) || isShadowAncestor(b, a);
  };
  const topHitElement = (x, y) => {
    if (typeof document.elementsFromPoint !== 'function') return null;
    let root = document;
    let top = null;
    for (let depth = 0; depth < 8; depth++) {
      const list = typeof root.elementsFromPoint === 'function' ? root.elementsFromPoint(x, y) : [];
      if (!list || list.length === 0) break;
      const candidate = list[0];
      if (!candidate || candidate === top) break;
      top = candidate;
      if (top.shadowRoot && typeof top.shadowRoot.elementsFromPoint === 'function') root = top.shadowRoot;
      else break;
    }
    return top;
  };
  if (!force && (this.disabled === true || (this.getAttribute && this.getAttribute('aria-disabled') === 'true'))) {
    return { ok: false, retryable: true, error: 'Click blocked: element is disabled (' + rawLabel + '; pass force: true to bypass)' };
  }
  const style = typeof getComputedStyle === 'function' ? getComputedStyle(this) : null;
  if (!force && style && (style.display === 'none' || style.visibility === 'hidden')) {
    return { ok: false, retryable: true, error: 'Click blocked: element is not visible (' + rawLabel + '; pass force: true to bypass)' };
  }
  if (this.scrollIntoView) this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const rect = this.getBoundingClientRect();
  const hasBox = rect.width > 0 && rect.height > 0;
  if (!hasBox) {
    if (force) {
      if (typeof this.click === 'function') this.click();
      else this.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
      return { ok: true, syntheticUsed: true };
    }
    return { ok: false, retryable: true, error: 'Click blocked: target ' + rawLabel + ' has zero bounding box (0x0) (pass force: true to bypass)' };
  }
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  if (!force && typeof document.elementsFromPoint === 'function') {
    const topHit = topHitElement(cx, cy);
    if (!topHit) {
      return { ok: false, retryable: true, error: 'Click blocked: target ' + rawLabel + ' is outside the viewport or not hit-testable' };
    }
    if (!isRelated(topHit, this)) {
      return { ok: false, retryable: true, occludedBy: describeEl(topHit), error: 'Click blocked: target ' + rawLabel + ' is covered by ' + describeEl(topHit) };
    }
  }
  return { ok: true, syntheticUsed: false, x: cx, y: cy, rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height } };
}`;

export const AX_TYPE_PROBE_FN = `function(force, rawLabel) {
  if (!this || !this.isConnected) return { stale: true };
  if (!force && (this.disabled === true || (this.getAttribute && this.getAttribute('aria-disabled') === 'true'))) {
    return { ok: false, retryable: true, error: 'Type blocked: element is disabled (' + rawLabel + ')' };
  }
  const style = typeof getComputedStyle === 'function' ? getComputedStyle(this) : null;
  if (!force && style && (style.display === 'none' || style.visibility === 'hidden')) {
    return { ok: false, retryable: true, error: 'Type blocked: element is not visible (' + rawLabel + ')' };
  }
  if (this.scrollIntoView) this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const rect = this.getBoundingClientRect();
  if (!force && (rect.width <= 0 || rect.height <= 0)) {
    return { ok: false, retryable: true, error: 'Type blocked: element has zero bounding box (0x0) (' + rawLabel + ')' };
  }
  const getAttr = (k) => (this.getAttribute ? (this.getAttribute(k) || '') : '');
  const inputTypeAttr = getAttr('type').toLowerCase();
  const autoCompleteAttr = getAttr('autocomplete').toLowerCase();
  const isSensitive = inputTypeAttr === 'password' || /one-time-code|current-password|new-password|cc-/i.test(autoCompleteAttr);
  const fieldHints = [
    getAttr('name'),
    this.id || '',
    getAttr('aria-label'),
    getAttr('title'),
    getAttr('placeholder'),
    getAttr('data-placeholder'),
    getAttr('autocomplete')
  ].filter(v => typeof v === 'string' && v.trim().length > 0).map(v => v.trim().slice(0, 80));
  return {
    ok: true,
    isSensitive,
    fieldHint: fieldHints[0] || '',
    fieldHints,
    rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
  };
}`;

export const AX_TYPE_DOM_FN = `function(text, clearFirst, requestedMode) {
  if (this.scrollIntoView) this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  if (this.focus) this.focus();
  const isCE = Boolean(this.isContentEditable);
  const useInsertText = requestedMode === 'insertText' || (requestedMode === 'auto' && isCE);
  if (useInsertText) {
    if (clearFirst) {
      if (isCE) this.textContent = '';
      else if (typeof this.select === 'function') { this.select(); try { document.execCommand('delete', false); } catch { this.value = ''; } }
    }
    return { ok: true, useInsertText: true };
  }
  const win = (this.ownerDocument && this.ownerDocument.defaultView) || window;
  const InputCtor = win.HTMLInputElement || HTMLInputElement;
  const TextAreaCtor = win.HTMLTextAreaElement || HTMLTextAreaElement;
  const InputEventCtor = win.InputEvent || (typeof InputEvent === 'function' ? InputEvent : null);
  const EventCtor = win.Event || Event;
  const dispatchInput = (inputType, data) => {
    const inputEvt = InputEventCtor
      ? new InputEventCtor('input', { bubbles: true, cancelable: false, composed: true, inputType, data })
      : new EventCtor('input', { bubbles: true, composed: true });
    this.dispatchEvent(inputEvt);
    this.dispatchEvent(new EventCtor('change', { bubbles: true, composed: true }));
  };
  if (this instanceof InputCtor || this instanceof TextAreaCtor) {
    const prev = this.value;
    const next = clearFirst ? text : prev + text;
    const proto = this instanceof TextAreaCtor ? TextAreaCtor.prototype : InputCtor.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && typeof desc.set === 'function') desc.set.call(this, next);
    else this.value = next;
    const tracker = this._valueTracker;
    if (tracker && typeof tracker.setValue === 'function') tracker.setValue(prev);
    dispatchInput(next.length === 0 ? 'deleteContentBackward' : 'insertText', next.length === 0 ? null : text);
    return { ok: true, useInsertText: false, length: this.value.length };
  }
  if (isCE) {
    if (clearFirst) this.textContent = '';
    this.textContent = (this.textContent || '') + text;
    const inputEvt = InputEventCtor
      ? new InputEventCtor('input', { bubbles: true, cancelable: false, composed: true, inputType: text.length === 0 ? 'deleteContentBackward' : 'insertText', data: text.length === 0 ? null : text })
      : new EventCtor('input', { bubbles: true, composed: true });
    this.dispatchEvent(inputEvt);
    return { ok: true, useInsertText: false, length: (this.textContent || '').length };
  }
  const prev = typeof this.value === 'string' ? this.value : '';
  const next = clearFirst ? text : prev + text;
  this.value = next;
  const tracker = this._valueTracker;
  if (tracker && typeof tracker.setValue === 'function') tracker.setValue(prev);
  dispatchInput(next.length === 0 ? 'deleteContentBackward' : 'insertText', next.length === 0 ? null : text);
  return { ok: true, useInsertText: false, length: String(this.value || '').length };
}`;

export const AX_HOVER_PROBE_FN = `function(force, rawLabel) {
  if (!this || !this.isConnected) return { stale: true };
  const style = typeof getComputedStyle === 'function' ? getComputedStyle(this) : null;
  if (!force && style && (style.display === 'none' || style.visibility === 'hidden')) {
    return { ok: false, retryable: true, error: 'Hover target hidden: ' + rawLabel };
  }
  if (this.scrollIntoView) this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const r = this.getBoundingClientRect();
  if (!r.width || !r.height) {
    return { ok: false, retryable: true, error: 'Hover target has zero bounding box (0x0): ' + rawLabel };
  }
  return { ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2, rect: { x: r.left, y: r.top, width: r.width, height: r.height } };
}`;

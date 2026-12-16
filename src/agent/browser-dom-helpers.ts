import type { BrowserSemanticTarget, BrowserSnapshotDiffStats } from "../shared/browser-types.js";

export interface RefSnapshotMeta {
  refId: string;
  role?: string;
  tag?: string;
  name?: string;
  placeholder?: string;
  hint?: string;
  backendNodeId?: number;
  frameId?: string;
  sessionId?: string;
}

export interface NormalizedTargetSpec {
  rawLabel: string;
  cssSelector?: string;
  refId?: string;
  isRef: boolean;
  semantic?: BrowserSemanticTarget;
}

export function normalizeTargetSpec(
  selector?: string,
  target?: BrowserSemanticTarget,
  resolveSelector?: (raw: string) => string
): NormalizedTargetSpec {
  const effectiveSelector = (selector ?? target?.selector ?? "").trim();
  if (effectiveSelector) {
    const refMatch = /^@(e\d+)$/i.exec(effectiveSelector);
    const resolved = resolveSelector ? resolveSelector(effectiveSelector) : effectiveSelector;
    return {
      rawLabel: effectiveSelector,
      cssSelector: resolved,
      refId: refMatch ? refMatch[1].toLowerCase() : undefined,
      isRef: Boolean(refMatch),
      semantic: target
    };
  }
  if (
    target &&
    (target.text || target.role || target.label || target.placeholder)
  ) {
    const parts: string[] = [];
    if (target.role) parts.push(`role=${target.role}`);
    if (target.label) parts.push(`label="${target.label}"`);
    if (target.placeholder) parts.push(`placeholder="${target.placeholder}"`);
    if (target.text) parts.push(`text="${target.text}"`);
    return {
      rawLabel: parts.join(" "),
      isRef: false,
      semantic: target
    };
  }
  throw new Error("Either selector or a semantic target (text, role, label, placeholder) is required");
}

/**
 * In-page JavaScript helper injected inside Runtime.evaluate IIFEs.
 * Supports CSS selectors (including Shadow DOM piercing) and semantic matching
 * by role, aria-label/label, placeholder, and visible text.
 */
export const IN_PAGE_FINDER_JS = `
const __nomsodIsVisible = (el) => {
  if (!el || el.nodeType !== 1) return false;
  const s = getComputedStyle(el);
  if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
};

const __nomsodDeepQuery = (root, sel) => {
  if (!root || !sel) return null;
  try {
    const direct = root.querySelector(sel);
    if (direct) return direct;
  } catch {
    return null;
  }
  const stack = [root];
  while (stack.length > 0) {
    const cur = stack.pop();
    const children = cur.children || [];
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child.shadowRoot) {
        try {
          const hit = child.shadowRoot.querySelector(sel);
          if (hit) return hit;
        } catch {}
        stack.push(child.shadowRoot);
      }
      stack.push(child);
    }
  }
  return null;
};

const __nomsodCollectAll = (root, maxNodes = 4000) => {
  const out = [];
  const stack = [root || document.documentElement];
  while (stack.length > 0 && out.length < maxNodes) {
    const cur = stack.pop();
    if (!cur) continue;
    if (cur.nodeType === 1) {
      const tag = cur.tagName.toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') continue;
      out.push(cur);
    }
    if (cur.shadowRoot) {
      stack.push(cur.shadowRoot);
    }
    const children = cur.children || [];
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i]);
    }
  }
  return out;
};

const __nomsodImplicitRole = (el) => {
  const explicit = (el.getAttribute('role') || '').trim().toLowerCase();
  if (explicit) return explicit;
  const tag = el.tagName.toLowerCase();
  if (tag === 'button') return 'button';
  if (tag === 'a' && el.hasAttribute('href')) return 'link';
  if (tag === 'textarea') return 'textbox';
  if (tag === 'select') return 'combobox';
  if (tag === 'input') {
    const t = (el.getAttribute('type') || 'text').toLowerCase();
    if (t === 'button' || t === 'submit' || t === 'reset') return 'button';
    if (t === 'checkbox') return 'checkbox';
    if (t === 'radio') return 'radio';
    if (t === 'search') return 'searchbox';
    return 'textbox';
  }
  if (el.isContentEditable) return 'textbox';
  if (/^h[1-6]$/.test(tag)) return 'heading';
  return '';
};

const __nomsodAccessibleLabel = (el) => {
  const aria = (el.getAttribute('aria-label') || '').trim();
  if (aria) return aria;
  const labelledBy = (el.getAttribute('aria-labelledby') || '').trim();
  if (labelledBy) {
    const parts = labelledBy.split(/\\s+/).map(id => {
      const ref = document.getElementById(id);
      return ref ? (ref.innerText || ref.textContent || '').trim() : '';
    }).filter(Boolean);
    if (parts.length > 0) return parts.join(' ');
  }
  if (el.labels && el.labels.length > 0) {
    const lbl = Array.from(el.labels).map(l => (l.innerText || l.textContent || '').trim()).filter(Boolean).join(' ');
    if (lbl) return lbl;
  }
  const title = (el.getAttribute('title') || '').trim();
  if (title) return title;
  return '';
};

const __nomsodFindElement = (spec) => {
  if (spec.cssSelector) {
    const direct = __nomsodDeepQuery(document, spec.cssSelector);
    if (direct) return direct;
  }
  const sem = spec.semantic;
  if (!sem || (!sem.text && !sem.role && !sem.label && !sem.placeholder)) return null;

  const exact = sem.exact === true;
  const wantRole = sem.role ? String(sem.role).trim().toLowerCase() : '';
  const wantLabel = sem.label ? String(sem.label).trim().toLowerCase() : '';
  const wantPlaceholder = sem.placeholder ? String(sem.placeholder).trim().toLowerCase() : '';
  const wantText = sem.text ? String(sem.text).trim().toLowerCase() : '';
  const wantIndex = typeof sem.index === 'number' && sem.index >= 0 ? Math.trunc(sem.index) : 0;

  const matchStr = (candidate, needle) => {
    if (!candidate) return false;
    const norm = candidate.replace(/\\s+/g, ' ').trim().toLowerCase();
    return exact ? norm === needle : norm.includes(needle);
  };

  const all = __nomsodCollectAll(document.body || document.documentElement);
  const scored = [];
  for (const el of all) {
    if (wantRole) {
      const r = __nomsodImplicitRole(el);
      if (r !== wantRole && el.tagName.toLowerCase() !== wantRole) continue;
    }
    if (wantPlaceholder) {
      const ph = (el.getAttribute('placeholder') || el.getAttribute('data-placeholder') || '').trim();
      if (!matchStr(ph, wantPlaceholder)) continue;
    }
    if (wantLabel) {
      const lbl = __nomsodAccessibleLabel(el);
      if (!matchStr(lbl, wantLabel)) continue;
    }
    let textScore = 0;
    if (wantText) {
      const lbl = __nomsodAccessibleLabel(el);
      const ph = (el.getAttribute('placeholder') || '').trim();
      const rawTxt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
      const hitLabel = matchStr(lbl, wantText);
      const hitPh = matchStr(ph, wantText);
      const hitTxt = matchStr(rawTxt, wantText);
      if (!hitLabel && !hitPh && !hitTxt) continue;
      // Prefer tightest leaf/interactive match over huge container divs
      textScore = (hitLabel || hitPh ? 50 : 0) + (rawTxt.toLowerCase() === wantText ? 40 : 0) - Math.min(rawTxt.length, 500) / 20;
    }
    const visible = __nomsodIsVisible(el);
    const interactive = Boolean(__nomsodImplicitRole(el)) || el.getAttribute('tabindex') !== null || typeof el.onclick === 'function';
    const score = (visible ? 100 : 0) + (interactive ? 30 : 0) + textScore;
    scored.push({ el, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored[wantIndex]?.el || null;
};

const __nomsodFindUniqueFallback = (fallbackSpec, rawLabel) => {
  if (!fallbackSpec || !fallbackSpec.semantic) return { el: null, healed: false, error: null };
  const sem = fallbackSpec.semantic;
  const exact = sem.exact === true;
  const wantRole = sem.role ? String(sem.role).trim().toLowerCase() : '';
  const wantLabel = sem.label ? String(sem.label).trim().toLowerCase() : '';
  const wantPlaceholder = sem.placeholder ? String(sem.placeholder).trim().toLowerCase() : '';
  const wantText = sem.text ? String(sem.text).trim().toLowerCase() : '';
  if (!wantRole && !wantLabel && !wantPlaceholder && !wantText) return { el: null, healed: false, error: null };
  const matchStr = (candidate, needle) => {
    if (!candidate) return false;
    const norm = candidate.replace(/\\\\s+/g, ' ').trim().toLowerCase();
    return exact ? norm === needle : norm.includes(needle);
  };
  const all = __nomsodCollectAll(document.body || document.documentElement);
  const matches = [];
  for (const node of all) {
    if (wantRole) {
      const r = __nomsodImplicitRole(node);
      if (r !== wantRole && node.tagName.toLowerCase() !== wantRole) continue;
    }
    if (wantPlaceholder) {
      const ph = (node.getAttribute('placeholder') || node.getAttribute('data-placeholder') || '').trim();
      if (!matchStr(ph, wantPlaceholder)) continue;
    }
    if (wantLabel) {
      const lbl = __nomsodAccessibleLabel(node);
      if (!matchStr(lbl, wantLabel)) continue;
    }
    if (wantText) {
      const lbl = __nomsodAccessibleLabel(node);
      const ph = (node.getAttribute('placeholder') || '').trim();
      const rawTxt = (node.innerText || node.textContent || '').replace(/\\\\s+/g, ' ').trim();
      if (!matchStr(lbl, wantText) && !matchStr(ph, wantText) && !matchStr(rawTxt, wantText)) continue;
    }
    matches.push(node);
  }
  const visibleMatches = matches.filter(__nomsodIsVisible);
  const candidates = visibleMatches.length > 0 ? visibleMatches : matches;
  if (candidates.length > 1) {
    return {
      el: null,
      healed: false,
      error: 'Ambiguous stale ref fallback for ' + rawLabel + ': matched ' + candidates.length + ' elements; call browser_snapshot again to refresh refs'
    };
  }
  if (candidates.length === 1) {
    return { el: candidates[0], healed: true, error: null };
  }
  return { el: null, healed: false, error: null };
};
`;

function normalizeLineForDiff(line: string): string {
  // Ignore shifted @eN ref numbers so inserting an element near the top doesn't mark the whole page [new].
  return line.trim().replace(/^\[@e\d+\s+/, "[@ref ");
}

export function computeSnapshotDiff(
  previousLines: string[],
  currentLines: string[]
): { lines: string[]; stats: BrowserSnapshotDiffStats } {
  const prevSet = new Set(previousLines.map(normalizeLineForDiff).filter(Boolean));
  let added = 0;
  let unchanged = 0;
  const out: string[] = [];

  for (const line of currentLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (prevSet.has(normalizeLineForDiff(trimmed))) {
      unchanged++;
    } else {
      added++;
      out.push(`[new] ${trimmed}`);
    }
  }

  return {
    lines: out,
    stats: {
      added,
      unchanged,
      total: added + unchanged
    }
  };
}

export function filterSnapshotLinesByQuery(lines: string[], query: string): string[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return lines;
  const matchedIndices = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].toLowerCase().includes(needle)) {
      if (i > 0) matchedIndices.add(i - 1);
      matchedIndices.add(i);
      if (i + 1 < lines.length) matchedIndices.add(i + 1);
    }
  }
  return Array.from(matchedIndices)
    .sort((a, b) => a - b)
    .map(idx => lines[idx]);
}

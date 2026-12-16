import type { BrowserSemanticTarget, BrowserSnapshotMode } from "../shared/browser-types.js";
import { IN_PAGE_FINDER_JS } from "./browser-dom-helpers.js";

export interface TargetScriptSpec {
  cssSelector?: string;
  semantic?: BrowserSemanticTarget;
  rawLabel: string;
  isRef: boolean;
}

export function buildClickProbeExpression(params: {
  spec: TargetScriptSpec;
  fallbackSemantic?: BrowserSemanticTarget;
  synthetic: boolean;
  force: boolean;
}): string {
  const { spec, fallbackSemantic, synthetic, force } = params;
  return `
      (function() {
        ${IN_PAGE_FINDER_JS}
        const __nomsodDescribeEl = (node) => {
          if (!node || node.nodeType !== 1) return '<unknown>';
          const tag = node.tagName.toLowerCase();
          const id = node.id ? '#' + node.id : '';
          const rawCls = typeof node.className === 'string'
            ? node.className
            : (node.getAttribute ? (node.getAttribute('class') || '') : '');
          const cls = rawCls.trim()
            ? '.' + rawCls.trim().split(/\\s+/).slice(0, 2).join('.')
            : '';
          return '<' + tag + id + cls + '>';
        };
        const __nomsodIsRelated = (a, b) => {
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
              if (root && root.host && cur === root) {
                cur = root.host;
              } else if (cur.parentNode) {
                cur = cur.parentNode;
              } else if (root && root.host) {
                cur = root.host;
              } else {
                break;
              }
            }
            return false;
          };
          return isShadowAncestor(a, b) || isShadowAncestor(b, a);
        };
        const __nomsodTopHitElement = (x, y) => {
          if (typeof document.elementsFromPoint !== 'function') return null;
          let root = document;
          let top = null;
          for (let depth = 0; depth < 8; depth++) {
            const list = typeof root.elementsFromPoint === 'function' ? root.elementsFromPoint(x, y) : [];
            if (!list || list.length === 0) break;
            const candidate = list[0];
            if (!candidate || candidate === top) break;
            top = candidate;
            if (top.shadowRoot && typeof top.shadowRoot.elementsFromPoint === 'function') {
              root = top.shadowRoot;
            } else {
              break;
            }
          }
          return top;
        };

        const primarySpec = ${JSON.stringify({ cssSelector: spec.cssSelector, semantic: spec.semantic })};
        const fallbackSpec = ${JSON.stringify(fallbackSemantic ? { semantic: fallbackSemantic } : null)};
        const rawLabel = ${JSON.stringify(spec.rawLabel)};
        const isRef = ${JSON.stringify(spec.isRef)};
        const synthetic = ${synthetic ? "true" : "false"};
        const force = ${force ? "true" : "false"};

        let el = __nomsodFindElement(primarySpec);
        let healedRef = false;
        if (!el && fallbackSpec) {
          const healed = __nomsodFindUniqueFallback(fallbackSpec, rawLabel);
          if (healed.error) {
            return { success: false, retryable: false, error: healed.error };
          }
          if (healed.el) {
            el = healed.el;
            healedRef = true;
          }
        }
        if (!el) {
          return {
            success: false,
            retryable: true,
            error: 'Element not found: ' + rawLabel + (isRef ? ' (ref may be stale after page update; call browser_snapshot again)' : '')
          };
        }
        if (!force && (el.disabled === true || el.getAttribute('aria-disabled') === 'true')) {
          return {
            success: false,
            retryable: true,
            error: 'Click blocked: element is disabled (' + rawLabel + '; pass force: true to bypass)'
          };
        }
        const style = getComputedStyle(el);
        if (!force && !synthetic && (style.display === 'none' || style.visibility === 'hidden')) {
          return {
            success: false,
            retryable: true,
            error: 'Click blocked: element is not visible (' + rawLabel + '; pass force: true to bypass)'
          };
        }
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const rect = el.getBoundingClientRect();
        const hasBox = rect.width > 0 && rect.height > 0;
        if (!hasBox) {
          if (force || synthetic) {
            if (typeof el.click === 'function') {
              el.click();
            } else {
              el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
            }
            return { success: true, syntheticUsed: true, healedRef };
          }
          return {
            success: false,
            retryable: true,
            error: 'Click blocked: target ' + rawLabel + ' has zero bounding box (0x0) (pass force: true to bypass)'
          };
        }
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        if (synthetic) {
          if (typeof el.click === 'function') {
            el.click();
          } else {
            el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
          }
          return { success: true, syntheticUsed: true, healedRef };
        }
        if (!force && typeof document.elementsFromPoint === 'function') {
          const topHit = __nomsodTopHitElement(cx, cy);
          if (!topHit) {
            return {
              success: false,
              retryable: true,
              error: 'Click blocked: target ' + rawLabel + ' is outside the viewport or not hit-testable'
            };
          }
          if (!__nomsodIsRelated(topHit, el)) {
            return {
              success: false,
              retryable: true,
              occludedBy: __nomsodDescribeEl(topHit),
              error: 'Click blocked: target ' + rawLabel + ' is covered by ' + __nomsodDescribeEl(topHit)
            };
          }
        }
        return {
          success: true,
          syntheticUsed: false,
          healedRef,
          x: cx,
          y: cy,
          rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
        };
      })()
    `;
}

export function buildTypeProbeExpression(params: {
  spec: TargetScriptSpec;
  fallbackSemantic?: BrowserSemanticTarget;
  inputMode: "auto" | "insertText" | "dom";
  clearFirst: boolean;
  force?: boolean;
}): string {
  const { spec, fallbackSemantic, inputMode, clearFirst, force = false } = params;
  return `
      (function() {
        ${IN_PAGE_FINDER_JS}
        const primarySpec = ${JSON.stringify({ cssSelector: spec.cssSelector, semantic: spec.semantic })};
        const fallbackSpec = ${JSON.stringify(fallbackSemantic ? { semantic: fallbackSemantic } : null)};
        const force = ${force ? "true" : "false"};
        let el = __nomsodFindElement(primarySpec);
        if (!el && fallbackSpec) {
          const healed = __nomsodFindUniqueFallback(fallbackSpec, ${JSON.stringify(spec.rawLabel)});
          if (healed.error) return { found: false, retryable: false, error: healed.error };
          el = healed.el;
        }
        if (!el) {
          return {
            found: false,
            retryable: true,
            error: 'Element not found: ' + ${JSON.stringify(spec.rawLabel)} + (${JSON.stringify(spec.isRef)} ? ' (ref may be stale after page update; call browser_snapshot again)' : '')
          };
        }
        if (!force && (el.disabled === true || el.getAttribute('aria-disabled') === 'true')) {
          return {
            found: false,
            retryable: true,
            error: 'Type blocked: element is disabled (' + ${JSON.stringify(spec.rawLabel)} + ')'
          };
        }
        const style = getComputedStyle(el);
        if (!force && (style.display === 'none' || style.visibility === 'hidden')) {
          return {
            found: false,
            retryable: true,
            error: 'Type blocked: element is not visible (' + ${JSON.stringify(spec.rawLabel)} + ')'
          };
        }
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const rect = el.getBoundingClientRect();
        if (!force && (rect.width <= 0 || rect.height <= 0)) {
          return {
            found: false,
            retryable: true,
            error: 'Type blocked: element has zero bounding box (0x0) (' + ${JSON.stringify(spec.rawLabel)} + ')'
          };
        }
        const isCE = Boolean(el.isContentEditable);
        const inputTypeAttr = (el.getAttribute('type') || '').toLowerCase();
        const autoCompleteAttr = (el.getAttribute('autocomplete') || '').toLowerCase();
        const isSensitive = inputTypeAttr === 'password' || /one-time-code|current-password|new-password|cc-/i.test(autoCompleteAttr);
        const fieldHints = [
          el.getAttribute('name'),
          el.id,
          el.getAttribute('aria-label'),
          typeof __nomsodAccessibleLabel === 'function' ? __nomsodAccessibleLabel(el) : '',
          el.getAttribute('title'),
          el.getAttribute('placeholder'),
          el.getAttribute('data-placeholder'),
          el.getAttribute('autocomplete')
        ].filter(v => typeof v === 'string' && v.trim().length > 0).map(v => v.trim().slice(0, 80));
        const fieldHint = fieldHints[0] || '';
        const requestedMode = ${JSON.stringify(inputMode)};
        const useInsertText = requestedMode === 'insertText' || (requestedMode === 'auto' && isCE);
        if (!useInsertText) {
          return {
            found: true,
            useInsertText: false,
            isSensitive,
            fieldHint,
            fieldHints,
            rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
          };
        }
        el.focus();
        if (${clearFirst ? "true" : "false"}) {
          if (isCE) {
            const sel = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(el);
            if (sel) {
              sel.removeAllRanges();
              sel.addRange(range);
              sel.deleteFromDocument();
            } else {
              el.textContent = '';
            }
          } else if (typeof el.select === 'function') {
            el.select();
            try { document.execCommand('delete', false); } catch { el.value = ''; }
          }
        } else if (isCE) {
          const sel = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(el);
          range.collapse(false);
          if (sel) {
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
        return {
          found: true,
          useInsertText: true,
          isSensitive,
          fieldHint,
          fieldHints,
          hasBox: rect.width > 0 && rect.height > 0,
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
          rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
        };
      })()
    `;
}

export function buildTypeDomExpression(params: {
  spec: TargetScriptSpec;
  fallbackSemantic?: BrowserSemanticTarget;
  text: string;
  clearFirst: boolean;
}): string {
  const { spec, fallbackSemantic, text, clearFirst } = params;
  return `
        (function() {
          ${IN_PAGE_FINDER_JS}
          const primarySpec = ${JSON.stringify({ cssSelector: spec.cssSelector, semantic: spec.semantic })};
          const fallbackSpec = ${JSON.stringify(fallbackSemantic ? { semantic: fallbackSemantic } : null)};
          let el = __nomsodFindElement(primarySpec);
          if (!el && fallbackSpec) {
            const healed = __nomsodFindUniqueFallback(fallbackSpec, ${JSON.stringify(spec.rawLabel)});
            if (healed.error) return { success: false, error: healed.error };
            el = healed.el;
          }
          if (!el) return { success: false, error: 'Element not found: ' + ${JSON.stringify(spec.rawLabel)} };
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          el.focus();

          const text = ${JSON.stringify(text)};
          const clearFirst = ${clearFirst ? "true" : "false"};
          const win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
          const InputCtor = win.HTMLInputElement || HTMLInputElement;
          const TextAreaCtor = win.HTMLTextAreaElement || HTMLTextAreaElement;
          const InputEventCtor = win.InputEvent || (typeof InputEvent === 'function' ? InputEvent : null);
          const EventCtor = win.Event || Event;

          const dispatchInputEvents = (inputType, data) => {
            const inputEvt = InputEventCtor
              ? new InputEventCtor('input', {
                  bubbles: true,
                  cancelable: false,
                  composed: true,
                  inputType,
                  data
                })
              : new EventCtor('input', { bubbles: true, composed: true });
            el.dispatchEvent(inputEvt);
            el.dispatchEvent(new EventCtor('change', { bubbles: true, composed: true }));
          };

          if (el instanceof InputCtor || el instanceof TextAreaCtor) {
            const prevValue = el.value;
            const nextValue = clearFirst ? text : prevValue + text;
            const proto = el instanceof TextAreaCtor ? TextAreaCtor.prototype : InputCtor.prototype;
            const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
            if (descriptor && typeof descriptor.set === 'function') {
              descriptor.set.call(el, nextValue);
            } else {
              el.value = nextValue;
            }
            const tracker = el._valueTracker;
            if (tracker && typeof tracker.setValue === 'function') {
              tracker.setValue(prevValue);
            }
            const inputType = nextValue.length === 0 ? 'deleteContentBackward' : 'insertText';
            dispatchInputEvents(inputType, nextValue.length === 0 ? null : text);
            return { success: true, length: el.value.length };
          }

          if (el.isContentEditable) {
            if (clearFirst) el.textContent = '';
            el.textContent = (el.textContent || '') + text;
            const inputType = text.length === 0 ? 'deleteContentBackward' : 'insertText';
            const inputEvt = InputEventCtor
              ? new InputEventCtor('input', {
                  bubbles: true,
                  cancelable: false,
                  composed: true,
                  inputType,
                  data: text.length === 0 ? null : text
                })
              : new EventCtor('input', { bubbles: true, composed: true });
            el.dispatchEvent(inputEvt);
            return { success: true, length: (el.textContent || '').length };
          }

          const prevValue = typeof el.value === 'string' ? el.value : '';
          const nextValue = clearFirst ? text : prevValue + text;
          el.value = nextValue;
          const tracker = el._valueTracker;
          if (tracker && typeof tracker.setValue === 'function') {
            tracker.setValue(prevValue);
          }
          const inputType = nextValue.length === 0 ? 'deleteContentBackward' : 'insertText';
          dispatchInputEvents(inputType, nextValue.length === 0 ? null : text);
          return { success: true, length: String(el.value ?? '').length };
        })()
      `;
}

export function buildSnapshotExpression(params: {
  selector: string | null;
  textOnly: boolean;
  mode: BrowserSnapshotMode;
  maxChars: number;
  maxDepth: number;
}): string {
  const { selector, textOnly, mode, maxChars, maxDepth } = params;
  return `
      (function() {
        ${IN_PAGE_FINDER_JS}
        const selector = ${JSON.stringify(selector)};
        const textOnly = ${textOnly ? "true" : "false"};
        const mode = ${JSON.stringify(mode)};
        const maxChars = ${maxChars};
        const root = selector ? __nomsodDeepQuery(document, selector) : document.body;
        if (!root) {
          return {
            title: document.title,
            url: location.href,
            selectorMatched: false,
            htmlSnippet: '',
            lines: [],
            refs: [],
            textContent: textOnly ? '' : undefined,
            truncated: false,
            totalChars: 0
          };
        }
        if (textOnly) {
          const raw = (root.innerText || '').replace(/\\r\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
          return {
            title: document.title,
            url: location.href,
            selectorMatched: true,
            htmlSnippet: '',
            lines: [],
            refs: [],
            textContent: raw.slice(0, maxChars),
            truncated: raw.length > maxChars,
            totalChars: raw.length
          };
        }

        // Only clear refs within root so scoped snapshots preserve external @eN refs.
        let refCounter = 0;
        if (!selector) {
          document.querySelectorAll('[data-nomsod-ref]').forEach(el => el.removeAttribute('data-nomsod-ref'));
        } else {
          root.querySelectorAll('[data-nomsod-ref]').forEach(el => el.removeAttribute('data-nomsod-ref'));
          document.querySelectorAll('[data-nomsod-ref]').forEach(el => {
            const m = /^e(\\d+)$/.exec(el.getAttribute('data-nomsod-ref') || '');
            if (m) refCounter = Math.max(refCounter, Number(m[1]));
          });
        }

        const interactiveTags = new Set(['a', 'button', 'input', 'select', 'textarea']);
        const leafInteractiveTags = new Set(['a', 'button', 'input', 'select', 'textarea']);
        const genericWrapperTags = new Set(['div', 'span', 'section', 'main', 'article', 'aside', 'header', 'footer', 'nav']);
        const interactiveRoles = new Set(['button', 'textbox', 'combobox', 'menuitem', 'checkbox', 'radio', 'switch', 'tab', 'link', 'searchbox', 'option']);
        const skipTags = new Set(['script', 'style', 'noscript', 'svg', 'path', 'template', 'head', 'meta', 'link']);
        const refs = [];

        const isInteractiveEl = (node) => {
          const tag = node.tagName.toLowerCase();
          const role = (node.getAttribute('role') || '').toLowerCase();
          const tabindex = node.getAttribute('tabindex');
          if (interactiveTags.has(tag) || interactiveRoles.has(role) || node.isContentEditable) {
            return true;
          }
          if (tabindex !== null && tabindex !== '-1') {
            if (!genericWrapperTags.has(tag)) return true;
            if (__nomsodAccessibleLabel(node)) return true;
            const hasDirectText = Array.from(node.childNodes).some(
              c => c.nodeType === Node.TEXT_NODE && (c.textContent || '').trim().length > 0
            );
            return hasDirectText;
          }
          return false;
        };

        if (mode === 'full') {
          function getTree(node, depth) {
            if (depth > ${maxDepth}) return '';
            if (!node) return '';
            if (node.nodeType === Node.TEXT_NODE) {
              const t = node.textContent ? node.textContent.trim() : '';
              return t ? t : '';
            }
            if (node.nodeType === Node.ELEMENT_NODE) {
              const tag = node.tagName.toLowerCase();
              if (skipTags.has(tag)) return '';
              let attrs = '';
              const role = node.getAttribute('role') || '';
              if (isInteractiveEl(node)) {
                const refId = 'e' + (++refCounter);
                node.setAttribute('data-nomsod-ref', refId);
                attrs += ' ref="@' + refId + '"';
                const label = __nomsodAccessibleLabel(node) || (node.innerText || node.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
                refs.push({ refId, role: __nomsodImplicitRole(node) || tag, tag, name: label, placeholder: node.getAttribute('placeholder') || '' });
              }
              if (node.id) attrs += ' id="' + node.id + '"';
              if (node.className && typeof node.className === 'string') attrs += ' class="' + node.className.trim() + '"';
              if (role) attrs += ' role="' + role + '"';
              if (node.getAttribute('aria-label')) attrs += ' aria-label="' + node.getAttribute('aria-label') + '"';
              if (tag === 'a' && node.href) attrs += ' href="' + String(node.href).split(/[?#]/, 1)[0] + '"';
              if (tag === 'button') attrs += ' button';
              // Do not reveal typed input values, textarea contents, passwords, or account identifiers in snapshots.
              if (tag === 'input' && node.type) attrs += ' type="' + node.type + '"';
              if (tag === 'textarea') return '<textarea' + attrs + '></textarea>';
              const childSources = node.shadowRoot ? Array.from(node.shadowRoot.childNodes) : Array.from(node.childNodes);
              const children = childSources.map(c => getTree(c, depth + 1)).filter(Boolean).join(' ');
              return '<' + tag + attrs + '>' + (children ? ' ' + children : '') + '</' + tag + '>';
            }
            return '';
          }
          const html = getTree(root, 0);
          return {
            title: document.title,
            url: location.href,
            selectorMatched: true,
            htmlSnippet: html,
            lines: [html],
            refs,
            truncated: html.length > maxChars,
            totalChars: html.length
          };
        }

        // Compact / Interactive mode: pruned, semantic-depth aware (transparent wrappers do not consume maxDepth),
        // zero class-bloat, shadow-DOM aware, no password/input value leaks, plus disambiguation hints.
        const lines = [];
        const interactiveEntries = [];
        const sanitizeHintPart = (s, maxLen) =>
          String(s || '').replace(/\\s+/g, ' ').replace(/"/g, "'").trim().slice(0, maxLen);

        const computeSnapshotHint = (node, ownText) => {
          const parts = [];
          const testId = sanitizeHintPart(
            node.getAttribute('data-testid') || node.getAttribute('data-test-id') || node.getAttribute('data-cy') || '',
            40
          );
          if (testId) parts.push('data-testid:' + testId);

          let iconName = sanitizeHintPart(node.getAttribute('data-icon') || '', 30);
          if (!iconName) {
            const svg = node.querySelector('svg');
            if (svg) {
              const svgTitle = svg.querySelector('title');
              iconName = sanitizeHintPart(
                (svgTitle && svgTitle.textContent) ||
                svg.getAttribute('aria-label') ||
                svg.getAttribute('data-icon') ||
                svg.getAttribute('data-lucide') ||
                '',
                30
              );
              if (!iconName) {
                const svgCls = typeof svg.getAttribute('class') === 'string' ? svg.getAttribute('class') : '';
                const m = /(?:^|\\s)(?:lucide|fa|icon|bi|ri|ti|mdi)-([a-z0-9_-]+)/i.exec(svgCls);
                if (m) iconName = sanitizeHintPart(m[1], 30);
              }
            }
          }
          if (!iconName) {
            const iconEl = node.querySelector('i[class], span[class*="icon"], [data-icon]');
            if (iconEl) {
              iconName = sanitizeHintPart(iconEl.getAttribute('data-icon') || '', 30);
              if (!iconName) {
                const cls = typeof iconEl.className === 'string' ? iconEl.className : '';
                const m = /(?:^|\\s)(?:fa|icon|lucide|bi|ri|ti|mdi)-([a-z0-9_-]+)/i.exec(cls);
                if (m) iconName = sanitizeHintPart(m[1], 30);
                else if (/material-icons|material-symbols/i.test(cls)) {
                  iconName = sanitizeHintPart(iconEl.textContent || '', 30);
                }
              }
            }
          }
          if (iconName) parts.push('icon:' + iconName);

          const img = node.querySelector('img');
          if (img) {
            let imgHint = sanitizeHintPart(img.getAttribute('alt') || '', 30);
            if (!imgHint) {
              const src = String(img.getAttribute('src') || '');
              if (src && !/^data:/i.test(src)) {
                const seg = src.split(/[?#]/, 1)[0].split('/').pop() || '';
                imgHint = sanitizeHintPart(seg.replace(/\\.[a-z0-9]{2,5}$/i, ''), 30);
              }
            }
            if (imgHint) parts.push('img:' + imgHint);
          }

          let ctxLabel = '';
          const container = node.parentElement
            ? node.parentElement.closest('tr, li, article, section, [role="row"], [role="listitem"], [role="dialog"], [role="region"], form, fieldset')
            : null;
          if (container && container !== node) {
            const containerAria = sanitizeHintPart(container.getAttribute('aria-label') || '', 36);
            if (containerAria) {
              ctxLabel = containerAria;
            } else {
              const headingOrCell = container.querySelector('h1, h2, h3, h4, h5, h6, legend, th, td:first-child, [data-row-label]');
              if (headingOrCell && headingOrCell !== node && !node.contains(headingOrCell)) {
                const t = sanitizeHintPart(headingOrCell.textContent || '', 36);
                if (t && t.toLowerCase() !== (ownText || '').toLowerCase()) {
                  ctxLabel = t;
                }
              }
            }
          }
          if (ctxLabel) parts.push('in:' + ctxLabel);

          return parts.slice(0, 3).join('; ').slice(0, 100);
        };

        const walkCompact = (node, semanticDepth, rawDepth) => {
          if (!node || semanticDepth > ${maxDepth} + 8 || rawDepth > 64 || lines.length >= 600) return;
          if (node.nodeType !== Node.ELEMENT_NODE) return;
          const tag = node.tagName.toLowerCase();
          if (skipTags.has(tag)) return;
          const style = getComputedStyle(node);
          if (style.display === 'none' || style.visibility === 'hidden') return;

          const interactive = isInteractiveEl(node);
          const role = __nomsodImplicitRole(node) || tag;
          const label = __nomsodAccessibleLabel(node);
          const placeholder = (node.getAttribute('placeholder') || node.getAttribute('data-placeholder') || '').trim();
          const directText = Array.from(node.childNodes)
            .filter(c => c.nodeType === Node.TEXT_NODE)
            .map(c => (c.textContent || '').replace(/\\s+/g, ' ').trim())
            .filter(Boolean)
            .join(' ')
            .slice(0, 140);

          let emitted = false;
          if (interactive) {
            const refId = 'e' + (++refCounter);
            node.setAttribute('data-nomsod-ref', refId);
            const ownText = (tag === 'input' || tag === 'textarea')
              ? ''
              : (node.innerText || node.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 100);
            const displayName = label || ownText;
            const refEntry = { refId, role, tag, name: displayName, placeholder };
            refs.push(refEntry);
            const meta = ['@' + refId, role];
            if (tag === 'input' && node.type) meta.push('type=' + node.type);
            if (node.id) meta.push('#' + node.id);
            if (placeholder) meta.push('placeholder="' + placeholder.slice(0, 60) + '"');
            if (node.disabled) meta.push('disabled');
            if (node.getAttribute('aria-checked') === 'true' || node.checked === true) meta.push('checked');
            const suffix = displayName ? ' ' + displayName : '';
            const lineIdx = lines.length;
            lines.push('[' + meta.join(' ') + ']' + suffix);
            interactiveEntries.push({
              lineIdx,
              meta,
              suffix,
              role,
              displayName,
              node,
              refEntry
            });
            emitted = true;
            if (mode === 'interactive' && leafInteractiveTags.has(tag)) {
              // Still traverse shadowRoot if host is interactive
              if (node.shadowRoot) {
                for (const c of Array.from(node.shadowRoot.children)) walkCompact(c, semanticDepth + 1, rawDepth + 1);
              }
              return;
            }
          } else if (mode === 'compact') {
            if (/^h[1-6]$/.test(tag)) {
              const headingText = (node.innerText || node.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 140);
              if (headingText) lines.push('[' + tag + '] ' + headingText);
              return;
            }
            if (directText) {
              const prefix = node.id ? '[' + tag + ' #' + node.id + '] ' : '';
              lines.push(prefix + directText);
              emitted = true;
            }
          }

          const nextSemanticDepth = emitted ? semanticDepth + 1 : semanticDepth;
          if (node.shadowRoot) {
            for (const c of Array.from(node.shadowRoot.children)) walkCompact(c, nextSemanticDepth, rawDepth + 1);
          }
          for (const c of Array.from(node.children)) walkCompact(c, nextSemanticDepth, rawDepth + 1);
        };

        walkCompact(root, 0, 0);

        const roleNameCounts = new Map();
        for (const entry of interactiveEntries) {
          const key = entry.role + '\\0' + entry.displayName.trim().toLowerCase();
          roleNameCounts.set(key, (roleNameCounts.get(key) || 0) + 1);
        }
        for (const entry of interactiveEntries) {
          const key = entry.role + '\\0' + entry.displayName.trim().toLowerCase();
          const needsHint = !entry.displayName.trim() || (roleNameCounts.get(key) || 0) > 1;
          if (needsHint) {
            const hint = computeSnapshotHint(entry.node, entry.displayName);
            if (hint) {
              entry.meta.push('hint="' + hint + '"');
              lines[entry.lineIdx] = '[' + entry.meta.join(' ') + ']' + entry.suffix;
              entry.refEntry.hint = hint;
            }
          }
        }

        return {
          title: document.title,
          url: location.href,
          selectorMatched: true,
          htmlSnippet: '',
          lines,
          refs,
          truncated: false,
          totalChars: 0
        };
      })()
    `;
}

export function buildHoverPointExpression(params: {
  spec: Pick<TargetScriptSpec, "cssSelector" | "semantic"> & { rawLabel?: string };
  fallbackSemantic?: BrowserSemanticTarget;
  force?: boolean;
}): string {
  const { spec, fallbackSemantic, force = false } = params;
  return `
      (function() {
        ${IN_PAGE_FINDER_JS}
        const primarySpec = ${JSON.stringify({ cssSelector: spec.cssSelector, semantic: spec.semantic })};
        const fallbackSpec = ${JSON.stringify(fallbackSemantic ? { semantic: fallbackSemantic } : null)};
        const force = ${force ? "true" : "false"};
        let e = __nomsodFindElement(primarySpec);
        if (!e && fallbackSpec) {
          const healed = __nomsodFindUniqueFallback(fallbackSpec, ${JSON.stringify(spec.rawLabel ?? "")});
          if (healed.error) return { error: healed.error, retryable: false };
          e = healed.el;
        }
        if (!e) return { error: 'Hover target missing: ' + ${JSON.stringify(spec.rawLabel ?? "")}, retryable: true };
        const style = getComputedStyle(e);
        if (!force && (style.display === 'none' || style.visibility === 'hidden')) {
          return { error: 'Hover target hidden: ' + ${JSON.stringify(spec.rawLabel ?? "")}, retryable: true };
        }
        e.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const r = e.getBoundingClientRect();
        if (!r.width || !r.height) {
          return { error: 'Hover target has zero bounding box (0x0): ' + ${JSON.stringify(spec.rawLabel ?? "")}, retryable: true };
        }
        return {
          x: r.left + r.width / 2,
          y: r.top + r.height / 2,
          rect: { x: r.left, y: r.top, width: r.width, height: r.height }
        };
      })()
    `;
}

export function buildAuditExpression(): string {
  return [
    "(async () => {",
    "const inputs=[...document.querySelectorAll('input:not([type=hidden]),select,textarea')];",
    "const buttons=[...document.querySelectorAll('button,[role=button]')];",
    "const images=[...document.querySelectorAll('img')];",
    "const hasName = e => Boolean((e.getAttribute('aria-label')||'').trim() ||",
    "(e.getAttribute('aria-labelledby')||'').trim() ||",
    "(e.getAttribute('title')||'').trim() ||",
    "(e.innerText||e.textContent||'').trim());",
    "const nav=performance.getEntriesByType('navigation')[0];",
    "let lcpMs=null;let clsVal=0;let hasLs=false;let inpVal=null;",
    "const observers=[];",
    "const collectBuffered = (type, handler) => {",
    "  if (typeof PerformanceObserver !== 'function') return;",
    "  try {",
    "    const obs = new PerformanceObserver(list => { for (const e of list.getEntries()) handler(e); });",
    "    obs.observe({ type, buffered: true });",
    "    observers.push({ obs, handler });",
    "  } catch {}",
    "};",
    "collectBuffered('largest-contentful-paint', e => { if (typeof e.startTime === 'number') lcpMs = Math.round(e.startTime); });",
    "collectBuffered('layout-shift', e => { if (!e.hadRecentInput && typeof e.value === 'number') { clsVal += e.value; hasLs = true; } });",
    "collectBuffered('event', e => { if (e.interactionId && typeof e.duration === 'number') inpVal = inpVal === null ? e.duration : Math.max(inpVal, e.duration); });",
    "collectBuffered('first-input', e => { if (inpVal === null && typeof e.duration === 'number') inpVal = e.duration; });",
    "if (observers.length > 0) {",
    "  await new Promise(resolve => setTimeout(resolve, 50));",
    "  for (const item of observers) {",
    "    try { for (const e of item.obs.takeRecords()) item.handler(e); } catch {}",
    "    try { item.obs.disconnect(); } catch {}",
    "  }",
    "}",
    "if (lcpMs === null && performance.getEntriesByType) {",
    "  const lcpEntries = performance.getEntriesByType('largest-contentful-paint');",
    "  const lcpLast = lcpEntries && lcpEntries.length ? lcpEntries[lcpEntries.length - 1] : null;",
    "  if (lcpLast && typeof lcpLast.startTime === 'number') lcpMs = Math.round(lcpLast.startTime);",
    "}",
    "const ttfbMs=nav&&typeof nav.responseStart==='number'?Math.max(0,Math.round(nav.responseStart-(nav.requestStart||0))):null;",
    "return { url: location.origin+location.pathname,",
    "viewport: {width:innerWidth,height:innerHeight,documentWidth:document.documentElement.scrollWidth},",
    "horizontalOverflow:document.documentElement.scrollWidth>innerWidth+1,",
    "missingImageAlt:images.filter(e=>!e.hasAttribute('alt')).length,",
    "unlabeledInputs:inputs.filter(e=>!(e.labels&&e.labels.length)&&!hasName(e)).length,",
    "unlabeledButtons:buttons.filter(e=>!hasName(e)).length,",
    "navigationTiming:nav ? {",
    "dnsMs:Math.round(nav.domainLookupEnd-nav.domainLookupStart),",
    "connectMs:Math.round(nav.connectEnd-nav.connectStart),",
    "responseMs:Math.round(nav.responseEnd-nav.responseStart),",
    "domContentLoadedMs:Math.round(nav.domContentLoadedEventEnd),",
    "loadMs:Math.round(nav.loadEventEnd)",
    "} : null,",
    "webVitals: {",
    "lcpMs,",
    "cls:hasLs?Math.round(clsVal*10000)/10000:0,",
    "inpMs:inpVal!==null?Math.round(inpVal):null,",
    "ttfbMs",
    "} }; })()"
  ].join("");
}

import type { BrowserSemanticTarget, BrowserSnapshotMode } from "../shared/browser-types.js";
import { IN_PAGE_FINDER_JS } from "./browser-dom-helpers.js";

export interface TargetScriptSpec {
  cssSelector?: string;
  semantic?: BrowserSemanticTarget;
  rawLabel: string;
  isRef: boolean;
}

export function buildTypeProbeExpression(params: {
  spec: TargetScriptSpec;
  fallbackSemantic?: BrowserSemanticTarget;
  inputMode: "auto" | "insertText" | "dom";
  clearFirst: boolean;
}): string {
  const { spec, fallbackSemantic, inputMode, clearFirst } = params;
  return `
      (function() {
        ${IN_PAGE_FINDER_JS}
        const primarySpec = ${JSON.stringify({ cssSelector: spec.cssSelector, semantic: spec.semantic })};
        const fallbackSpec = ${JSON.stringify(fallbackSemantic ? { semantic: fallbackSemantic } : null)};
        let el = __nomsodFindElement(primarySpec);
        if (!el && fallbackSpec) {
          const healed = __nomsodFindUniqueFallback(fallbackSpec, ${JSON.stringify(spec.rawLabel)});
          if (healed.error) return { found: false, error: healed.error };
          el = healed.el;
        }
        if (!el) {
          return {
            found: false,
            error: 'Element not found: ' + ${JSON.stringify(spec.rawLabel)} + (${JSON.stringify(spec.isRef)} ? ' (ref may be stale after page update; call browser_snapshot again)' : '')
          };
        }
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const rect = el.getBoundingClientRect();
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
          return { found: true, useInsertText: false, isSensitive, fieldHint, fieldHints };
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
          y: rect.top + rect.height / 2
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
        // zero class-bloat, shadow-DOM aware, no password/input value leaks.
        const lines = [];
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
            refs.push({ refId, role, tag, name: displayName, placeholder });
            const meta = ['@' + refId, role];
            if (tag === 'input' && node.type) meta.push('type=' + node.type);
            if (node.id) meta.push('#' + node.id);
            if (placeholder) meta.push('placeholder="' + placeholder.slice(0, 60) + '"');
            if (node.disabled) meta.push('disabled');
            if (node.getAttribute('aria-checked') === 'true' || node.checked === true) meta.push('checked');
            const suffix = displayName ? ' ' + displayName : '';
            lines.push('[' + meta.join(' ') + ']' + suffix);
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
}): string {
  const { spec, fallbackSemantic } = params;
  return `
      (function() {
        ${IN_PAGE_FINDER_JS}
        const primarySpec = ${JSON.stringify({ cssSelector: spec.cssSelector, semantic: spec.semantic })};
        const fallbackSpec = ${JSON.stringify(fallbackSemantic ? { semantic: fallbackSemantic } : null)};
        let e = __nomsodFindElement(primarySpec);
        if (!e && fallbackSpec) {
          const healed = __nomsodFindUniqueFallback(fallbackSpec, ${JSON.stringify(spec.rawLabel ?? "")});
          if (healed.error) return { error: healed.error };
          e = healed.el;
        }
        if (!e) return null;
        e.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const r = e.getBoundingClientRect();
        if (!r.width || !r.height) return null;
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()
    `;
}

export function buildAuditExpression(): string {
  return [
    "(() => {",
    "const inputs=[...document.querySelectorAll('input:not([type=hidden]),select,textarea')];",
    "const buttons=[...document.querySelectorAll('button,[role=button]')];",
    "const images=[...document.querySelectorAll('img')];",
    "const hasName = e => Boolean((e.getAttribute('aria-label')||'').trim() ||",
    "(e.getAttribute('aria-labelledby')||'').trim() ||",
    "(e.getAttribute('title')||'').trim() ||",
    "(e.innerText||e.textContent||'').trim());",
    "const nav=performance.getEntriesByType('navigation')[0];",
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
    "} : null }; })()"
  ].join("");
}

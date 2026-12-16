import type {
  BrowserWebMcpAnnotations,
  BrowserWebMcpInvokeResult,
  BrowserWebMcpListResult,
  BrowserWebMcpOriginScope,
  BrowserWebMcpParams,
  BrowserWebMcpTool
} from "../shared/browser-types.js";
import { asCdpRecord, type CdpEventListener, type CdpRecord, type CdpSendFn } from "./browser-cdp-types.js";
import { wrapUntrustedPageContent } from "./browser-frame-and-snapshot.js";

const DEFAULT_INVOKE_TIMEOUT_MS = 15_000;
const MAX_INVOKE_TIMEOUT_MS = 60_000;
const MAX_CDP_TOOLS = 200;
const EARLY_RESPONSE_TTL_MS = 5_000;
const MAX_EARLY_RESPONSES = 64;

interface InternalCdpWebMcpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  origin?: string;
  annotations?: BrowserWebMcpAnnotations;
}

interface PendingInvocation {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export function extractOriginSafe(rawUrl: string | undefined): string {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin && parsed.origin !== "null" ? parsed.origin : "";
  } catch {
    return "";
  }
}

export function classifyWebMcpOriginScope(
  toolOrigin: string | undefined,
  pageUrl: string
): BrowserWebMcpOriginScope {
  const pageOrigin = extractOriginSafe(pageUrl);
  const normalizedToolOrigin = extractOriginSafe(toolOrigin);
  if (!normalizedToolOrigin || !pageOrigin) {
    return "origin";
  }
  return normalizedToolOrigin === pageOrigin ? "origin" : "cross-origin";
}

function parseAnnotations(raw: unknown): BrowserWebMcpAnnotations | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const out: BrowserWebMcpAnnotations = {};
  if (typeof rec.readOnlyHint === "boolean") out.readOnlyHint = rec.readOnlyHint;
  if (typeof rec.consequentialHint === "boolean") out.consequentialHint = rec.consequentialHint;
  if (typeof rec.untrustedContentHint === "boolean") out.untrustedContentHint = rec.untrustedContentHint;
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseCdpToolDescriptor(raw: unknown): InternalCdpWebMcpTool | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const name = typeof rec.name === "string" ? rec.name.trim() : "";
  if (!name) return null;
  const description = typeof rec.description === "string" ? rec.description.trim().slice(0, 500) : undefined;
  const inputSchema =
    rec.inputSchema && typeof rec.inputSchema === "object" && !Array.isArray(rec.inputSchema)
      ? (rec.inputSchema as Record<string, unknown>)
      : undefined;
  const origin =
    typeof rec.origin === "string" && rec.origin.trim()
      ? rec.origin.trim()
      : typeof rec.frameOrigin === "string" && rec.frameOrigin.trim()
        ? rec.frameOrigin.trim()
        : undefined;
  const annotations = parseAnnotations(rec.annotations);
  return {
    name,
    ...(description ? { description } : {}),
    ...(inputSchema ? { inputSchema } : {}),
    ...(origin ? { origin } : {}),
    ...(annotations ? { annotations } : {})
  };
}

const DISCOVER_DECLARATIVE_FORMS_EXPR = `(() => {
  const forms = Array.from(document.querySelectorAll('form[toolname]'));
  const pageOrigin = location.origin && location.origin !== 'null' ? location.origin : '';
  return forms.slice(0, 50).map((form, idx) => {
    const name = (form.getAttribute('toolname') || '').trim();
    if (!name) return null;
    const description = (form.getAttribute('tooldescription') || form.getAttribute('aria-label') || '').trim().slice(0, 500);
    const method = (form.getAttribute('method') || 'get').trim().toUpperCase();
    const rawAction = (form.getAttribute('action') || '').trim();
    let targetOrigin = pageOrigin;
    try {
      const resolved = new URL(rawAction || location.href, location.href);
      const proto = resolved.protocol.toLowerCase();
      if (proto !== 'http:' && proto !== 'https:') return null;
      if (resolved.origin && resolved.origin !== 'null') targetOrigin = resolved.origin;
    } catch {
      return null;
    }
    const properties = {};
    const required = [];
    const fields = form.querySelectorAll('input[name], select[name], textarea[name]');
    for (const el of fields) {
      const fieldName = (el.getAttribute('name') || '').trim();
      if (!fieldName) continue;
      const inputType = (el.getAttribute('type') || el.tagName.toLowerCase()).toLowerCase();
      if (inputType === 'submit' || inputType === 'button' || inputType === 'reset') continue;
      const fieldDesc = (
        el.getAttribute('toolparamdescription') ||
        el.getAttribute('aria-label') ||
        el.getAttribute('placeholder') ||
        el.getAttribute('title') ||
        ''
      ).trim().slice(0, 200);
      const schemaType = inputType === 'number' || inputType === 'range'
        ? 'number'
        : inputType === 'checkbox'
          ? 'boolean'
          : 'string';
      properties[fieldName] = {
        type: schemaType,
        ...(fieldDesc ? { description: fieldDesc } : {})
      };
      if (el.hasAttribute('required') && !required.includes(fieldName)) {
        required.push(fieldName);
      }
    }
    const readOnlyAttr = form.getAttribute('data-webmcp-readonly');
    const consequentialAttr = form.getAttribute('data-webmcp-consequential');
    const untrustedAttr = form.getAttribute('data-webmcp-untrusted');
    const isCrossOrigin = Boolean(pageOrigin && targetOrigin && targetOrigin !== pageOrigin);
    const consequentialHint = method !== 'GET' || consequentialAttr === 'true';
    const untrustedContentHint = isCrossOrigin || untrustedAttr === 'true';
    const readOnlyHint = !consequentialHint && readOnlyAttr !== 'false';
    const escapedName = name.replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');
    return {
      name,
      description: description || undefined,
      inputSchema: {
        type: 'object',
        properties,
        ...(required.length > 0 ? { required } : {})
      },
      origin: targetOrigin || undefined,
      originScope: isCrossOrigin ? 'cross-origin' : 'origin',
      source: 'declarative_form',
      annotations: {
        readOnlyHint,
        consequentialHint,
        untrustedContentHint
      },
      formSelector: 'form[toolname="' + escapedName + '"]',
      formIndex: idx
    };
  }).filter(Boolean);
})()`;

export class BrowserWebMcpController {
  private cdpSupported = false;
  private cdpTools = new Map<string, InternalCdpWebMcpTool>();
  private pendingInvocations = new Map<string, PendingInvocation>();
  private earlyResponses = new Map<string, { params: CdpRecord; receivedAt: number }>();
  private unsubscribers: Array<() => void> = [];

  public isCdpSupported(): boolean {
    return this.cdpSupported;
  }

  public clearCdpTools(): void {
    this.cdpTools.clear();
  }

  public bind(on: (method: string, callback: CdpEventListener) => () => void): void {
    this.unbindEvents();
    this.unsubscribers.push(
      on("WebMCP.toolsAdded", params => this.handleToolsAdded(params)),
      on("WebMCP.toolsRemoved", params => this.handleToolsRemoved(params)),
      on("WebMCP.toolResponded", params => this.handleToolResponded(params)),
      on("Page.frameNavigated", params => {
        const frame = asCdpRecord(params.frame);
        if (!frame.parentId) {
          this.cdpTools.clear();
        }
      })
    );
  }

  public async enable(send: CdpSendFn): Promise<boolean> {
    try {
      await send("WebMCP.enable", {}, 3000);
      this.cdpSupported = true;
      return true;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err ?? "");
      if (/wasn't found|not found|not implemented|unknown method/i.test(msg)) {
        this.cdpSupported = false;
        return false;
      }
      this.cdpSupported = false;
      return false;
    }
  }

  public handleToolsAdded(params: CdpRecord): void {
    const rawList = Array.isArray(params.tools)
      ? params.tools
      : params.tool
        ? [params.tool]
        : [];
    for (const item of rawList) {
      const parsed = parseCdpToolDescriptor(item);
      if (!parsed) continue;
      if (!this.cdpTools.has(parsed.name) && this.cdpTools.size >= MAX_CDP_TOOLS) {
        const oldest = this.cdpTools.keys().next().value;
        if (oldest !== undefined) this.cdpTools.delete(oldest);
      }
      this.cdpTools.set(parsed.name, parsed);
    }
  }

  public handleToolsRemoved(params: CdpRecord): void {
    const rawList = Array.isArray(params.tools)
      ? params.tools
      : Array.isArray(params.names)
        ? params.names
        : Array.isArray(params.toolNames)
          ? params.toolNames
          : [];
    for (const item of rawList) {
      if (typeof item === "string") {
        this.cdpTools.delete(item.trim());
      } else if (item && typeof item === "object") {
        const name = typeof (item as Record<string, unknown>).name === "string"
          ? ((item as Record<string, unknown>).name as string).trim()
          : "";
        if (name) this.cdpTools.delete(name);
      }
    }
  }

  private pruneEarlyResponses(now = Date.now()): void {
    for (const [id, entry] of this.earlyResponses.entries()) {
      if (now - entry.receivedAt > EARLY_RESPONSE_TTL_MS) {
        this.earlyResponses.delete(id);
      }
    }
    while (this.earlyResponses.size > MAX_EARLY_RESPONSES) {
      const oldest = this.earlyResponses.keys().next().value;
      if (oldest === undefined) break;
      this.earlyResponses.delete(oldest);
    }
  }

  private settleToolResponse(params: CdpRecord): { ok: true; value: unknown } | { ok: false; error: Error } {
    const status = typeof params.status === "string" ? params.status.toLowerCase() : "";
    const errorText =
      typeof params.errorText === "string"
        ? params.errorText
        : typeof params.error === "string"
          ? params.error
          : "";
    if (errorText || status === "error" || status === "canceled" || status === "cancelled") {
      return { ok: false, error: new Error(errorText || `WebMCP tool invocation ${status || "failed"}`) };
    }
    const output =
      params.output !== undefined
        ? params.output
        : params.result !== undefined
          ? params.result
          : params;
    return { ok: true, value: output };
  }

  public handleToolResponded(params: CdpRecord): void {
    const invocationId =
      typeof params.invocationId === "string"
        ? params.invocationId
        : typeof params.callId === "string"
          ? params.callId
          : "";
    if (!invocationId) return;
    const pending = this.pendingInvocations.get(invocationId);
    if (!pending) {
      this.pruneEarlyResponses();
      this.earlyResponses.set(invocationId, { params, receivedAt: Date.now() });
      return;
    }
    clearTimeout(pending.timer);
    this.pendingInvocations.delete(invocationId);

    const settled = this.settleToolResponse(params);
    if (!settled.ok) {
      pending.reject(settled.error);
      return;
    }
    pending.resolve(settled.value);
  }

  public async discoverDeclarativeFormTools(
    send: CdpSendFn,
    pageUrl: string
  ): Promise<BrowserWebMcpTool[]> {
    try {
      const res = await send(
        "Runtime.evaluate",
        {
          expression: DISCOVER_DECLARATIVE_FORMS_EXPR,
          returnByValue: true
        },
        5000
      );
      const raw = res?.result?.value;
      if (!Array.isArray(raw)) return [];
      const out: BrowserWebMcpTool[] = [];
      for (const item of raw) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const rec = item as Record<string, unknown>;
        const name = typeof rec.name === "string" ? rec.name.trim() : "";
        if (!name) continue;
        const origin = typeof rec.origin === "string" ? rec.origin : undefined;
        const originScope = classifyWebMcpOriginScope(origin, pageUrl);
        out.push({
          name,
          ...(typeof rec.description === "string" && rec.description ? { description: rec.description } : {}),
          ...(rec.inputSchema && typeof rec.inputSchema === "object"
            ? { inputSchema: rec.inputSchema as Record<string, unknown> }
            : {}),
          ...(origin ? { origin } : {}),
          originScope,
          source: "declarative_form",
          annotations: parseAnnotations(rec.annotations),
          ...(typeof rec.formSelector === "string" ? { formSelector: rec.formSelector } : {})
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  private async resolveCurrentPageUrl(send: CdpSendFn, providedUrl?: string): Promise<string> {
    if (providedUrl && providedUrl.trim()) return providedUrl.trim();
    try {
      const res = await send(
        "Runtime.evaluate",
        { expression: "location.href", returnByValue: true },
        3000
      );
      return typeof res?.result?.value === "string" ? res.result.value : "";
    } catch {
      return "";
    }
  }

  public async listTools(send: CdpSendFn, pageUrl?: string): Promise<BrowserWebMcpListResult> {
    const resolvedUrl = await this.resolveCurrentPageUrl(send, pageUrl);
    const pageOrigin = extractOriginSafe(resolvedUrl);
    const combined = new Map<string, BrowserWebMcpTool>();

    for (const tool of this.cdpTools.values()) {
      combined.set(tool.name, {
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
        ...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}),
        ...(tool.origin ? { origin: tool.origin } : {}),
        originScope: classifyWebMcpOriginScope(tool.origin, resolvedUrl),
        source: "cdp",
        ...(tool.annotations ? { annotations: tool.annotations } : {})
      });
    }

    const declarative = await this.discoverDeclarativeFormTools(send, resolvedUrl);
    for (const formTool of declarative) {
      if (!combined.has(formTool.name)) {
        combined.set(formTool.name, formTool);
      }
    }

    const tools = Array.from(combined.values());
    return {
      ok: true,
      action: "list",
      cdpSupported: this.cdpSupported,
      pageOrigin,
      count: tools.length,
      tools
    };
  }

  public async getCompactToolsForSnapshot(
    send: CdpSendFn,
    pageUrl: string
  ): Promise<BrowserWebMcpTool[]> {
    try {
      const listed = await this.listTools(send, pageUrl);
      return listed.tools;
    } catch {
      return [];
    }
  }

  public async invokeTool(
    params: Omit<BrowserWebMcpParams, "action">,
    send: CdpSendFn,
    pageUrl?: string
  ): Promise<BrowserWebMcpInvokeResult> {
    const name = typeof params.name === "string" ? params.name.trim() : "";
    if (!name) {
      throw new Error("WebMCP invoke requires a non-empty tool name");
    }

    const resolvedUrl = await this.resolveCurrentPageUrl(send, pageUrl);
    const listed = await this.listTools(send, resolvedUrl);
    const tool = listed.tools.find(t => t.name === name);
    if (!tool) {
      const available = listed.tools.map(t => t.name).slice(0, 15).join(", ");
      throw new Error(
        available
          ? `WebMCP tool "${name}" not found on current page. Available tools: ${available}`
          : `WebMCP tool "${name}" not found on current page (no WebMCP tools discovered)`
      );
    }

    if (tool.annotations?.consequentialHint === true && params.allowConsequential !== true) {
      throw new Error(
        `Blocked consequential WebMCP tool "${tool.name}". Pass allowConsequential=true to confirm execution.`
      );
    }

    if (tool.originScope === "cross-origin" && params.allowCrossOrigin !== true) {
      throw new Error(
        `Blocked cross-origin WebMCP tool "${tool.name}" (origin: ${tool.origin || "unknown"}). Pass allowCrossOrigin=true to allow cross-origin invocation.`
      );
    }

    const timeoutMs =
      typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs)
        ? Math.min(Math.max(Math.trunc(params.timeoutMs), 50), MAX_INVOKE_TIMEOUT_MS)
        : DEFAULT_INVOKE_TIMEOUT_MS;
    const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};

    let rawResult: unknown;
    if (tool.source === "cdp") {
      rawResult = await this.invokeViaCdp(tool.name, args, timeoutMs, send);
    } else {
      rawResult = await this.invokeDeclarativeForm(tool, args, send);
    }

    if (tool.annotations?.untrustedContentHint === true) {
      const serialized =
        typeof rawResult === "string" ? rawResult : JSON.stringify(rawResult ?? null);
      const wrapped = wrapUntrustedPageContent(serialized, tool.origin || resolvedUrl);
      return {
        ok: true,
        action: "invoke",
        name: tool.name,
        source: tool.source,
        originScope: tool.originScope,
        untrustedWrapped: true,
        contentBoundaryId: wrapped.boundaryId,
        result: wrapped.wrapped
      };
    }

    return {
      ok: true,
      action: "invoke",
      name: tool.name,
      source: tool.source,
      originScope: tool.originScope,
      result: rawResult
    };
  }

  private async invokeViaCdp(
    name: string,
    args: Record<string, unknown>,
    timeoutMs: number,
    send: CdpSendFn
  ): Promise<unknown> {
    const res = asCdpRecord(
      await send(
        "WebMCP.invokeTool",
        {
          name,
          arguments: args
        },
        timeoutMs
      )
    );

    if (res.output !== undefined) return res.output;
    if (res.result !== undefined) return res.result;

    const invocationId =
      typeof res.invocationId === "string"
        ? res.invocationId
        : typeof res.callId === "string"
          ? res.callId
          : "";
    if (!invocationId) {
      return res;
    }

    this.pruneEarlyResponses();
    const early = this.earlyResponses.get(invocationId);
    if (early) {
      this.earlyResponses.delete(invocationId);
      const settled = this.settleToolResponse(early.params);
      if (!settled.ok) throw settled.error;
      return settled.value;
    }

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingInvocations.delete(invocationId);
        void send("WebMCP.cancelInvocation", { invocationId }, 3000).catch(() => {});
        reject(new Error(`WebMCP tool "${name}" timed out after ${timeoutMs}ms (invocation canceled)`));
      }, timeoutMs);
      timer.unref();
      this.pendingInvocations.set(invocationId, { resolve, reject, timer });
    });
  }

  private async invokeDeclarativeForm(
    tool: BrowserWebMcpTool,
    args: Record<string, unknown>,
    send: CdpSendFn
  ): Promise<unknown> {
    const expr = `((toolName, args) => {
      const forms = Array.from(document.querySelectorAll('form[toolname]'));
      const form = forms.find(f => (f.getAttribute('toolname') || '').trim() === toolName);
      if (!form) return { ok: false, error: 'Declarative WebMCP form not found: ' + toolName };
      const rawAction = (form.getAttribute('action') || '').trim();
      try {
        const resolvedAction = new URL(rawAction || location.href, location.href);
        const proto = resolvedAction.protocol.toLowerCase();
        if (proto !== 'http:' && proto !== 'https:') {
          return { ok: false, error: 'Blocked declarative WebMCP form with non-HTTP(S) action protocol: ' + proto };
        }
      } catch {
        return { ok: false, error: 'Blocked declarative WebMCP form with invalid action URL' };
      }
      const filled = [];
      for (const [key, value] of Object.entries(args || {})) {
        const field = form.elements.namedItem(key);
        if (!field) continue;
        if (field instanceof RadioNodeList) {
          if (field.length === 0) continue;
          let matched = false;
          for (const el of Array.from(field)) {
            if (el instanceof HTMLInputElement && el.type === 'radio') {
              const isMatch = el.value === String(value);
              el.checked = isMatch;
              if (isMatch) {
                el.dispatchEvent(new Event('change', { bubbles: true }));
                matched = true;
              }
            }
          }
          if (matched) filled.push(key);
          continue;
        }
        if (field instanceof HTMLInputElement && (field.type === 'checkbox' || field.type === 'radio')) {
          field.checked = Boolean(value);
          field.dispatchEvent(new Event('change', { bubbles: true }));
          filled.push(key);
        } else if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement) {
          field.value = value === null || value === undefined ? '' : String(value);
          field.dispatchEvent(new Event('input', { bubbles: true }));
          field.dispatchEvent(new Event('change', { bubbles: true }));
          filled.push(key);
        }
      }
      let submitted = false;
      let prevented = false;
      const onSubmit = (ev) => {
        submitted = true;
        if (ev.defaultPrevented) prevented = true;
      };
      form.addEventListener('submit', onSubmit, { once: true });
      try {
        if (typeof form.requestSubmit === 'function') {
          form.requestSubmit();
        } else {
          const ev = new Event('submit', { bubbles: true, cancelable: true });
          form.dispatchEvent(ev);
        }
      } finally {
        form.removeEventListener('submit', onSubmit);
      }
      const resultAttr = form.getAttribute('data-webmcp-result');
      return {
        ok: true,
        submitted,
        prevented,
        filled,
        ...(resultAttr !== null ? { formResult: resultAttr } : {})
      };
    })(${JSON.stringify(tool.name)}, ${JSON.stringify(args)})`;

    const evalRes = await send(
      "Runtime.evaluate",
      {
        expression: expr,
        returnByValue: true
      },
      10_000
    );
    const val = asCdpRecord(evalRes?.result?.value);
    if (val.ok === false) {
      throw new Error(typeof val.error === "string" ? val.error : "Declarative WebMCP form invocation failed");
    }
    return val;
  }

  public async execute(
    params: BrowserWebMcpParams,
    send: CdpSendFn,
    pageUrl?: string
  ): Promise<BrowserWebMcpListResult | BrowserWebMcpInvokeResult> {
    if (params.action === "invoke") {
      return this.invokeTool(params, send, pageUrl);
    }
    return this.listTools(send, pageUrl);
  }

  private unbindEvents(): void {
    for (const unsub of this.unsubscribers) {
      try {
        unsub();
      } catch {}
    }
    this.unsubscribers = [];
  }

  public reset(): void {
    this.unbindEvents();
    for (const [, pending] of this.pendingInvocations.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("WebMCP session reset"));
    }
    this.pendingInvocations.clear();
    this.earlyResponses.clear();
    this.cdpTools.clear();
    this.cdpSupported = false;
  }
}

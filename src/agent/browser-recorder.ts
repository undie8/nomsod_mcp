import path from "node:path";
import type { BrowserSemanticTarget, BrowserStep } from "../shared/browser-types.js";
import type { RefSnapshotMeta } from "./browser-dom-helpers.js";

const MAX_RECORDED_STEPS = 32;

const SENSITIVE_FIELD_RE =
  /pass(?:word|wd|code|phrase)?|pwd|otp|totp|2fa|mfa|pin|secret|token|api[_-]?key|cvv|cvc|card|ssn/i;
const SECRET_VALUE_RE =
  /(?:^|\b)(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}|Bearer\s+[A-Za-z0-9._~+/-]{10,}|Basic\s+[A-Za-z0-9+/=]{10,})/i;
const SENSITIVE_QUERY_PARAM_RE =
  /(?:^|[_-])(?:token|code|key|sig|signature|auth|secret|pass(?:word|wd|code|phrase)?|pwd|session|sid|state|nonce|jwt|csrf|xsrf|otp|totp|2fa|mfa|pin|cvv|cvc|bearer|credential|cookie)(?:$|[_-])|(?:api|x[_-]?api|access|refresh|id|auth|client|csrf|xsrf|oauth|private|secret)[_-]?(?:key|token|secret|code)|session[_-]?id/i;

export interface RecordedStepMeta {
  step: BrowserStep;
  fragile?: boolean;
  redacted?: boolean;
}

export interface RecordCaptureContext {
  refMeta?: RefSnapshotMeta;
  isSensitive?: boolean;
  fieldHint?: string;
  fieldHints?: string[];
}

function sanitizeLabel(raw: string, maxLen = 120): string {
  return raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/`/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function sanitizeFieldToken(raw?: string): string {
  const cleaned = (raw || "value")
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
  return cleaned || "value";
}

export function sanitizeRecordedUrl(rawUrl: string): { url: string; redacted: boolean } {
  try {
    const parsed = new URL(rawUrl);
    let redacted = false;
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
      redacted = true;
    }
    if (parsed.hash) {
      parsed.hash = "";
      redacted = true;
    }
    for (const key of Array.from(new Set(parsed.searchParams.keys()))) {
      const values = parsed.searchParams.getAll(key);
      if (SENSITIVE_QUERY_PARAM_RE.test(key) || values.some(v => looksLikeSecretValue(v))) {
        parsed.searchParams.set(key, "REDACTED");
        redacted = true;
      }
    }
    return { url: parsed.toString(), redacted };
  } catch {
    return { url: rawUrl.split(/[?#]/, 1)[0], redacted: false };
  }
}

export function isSensitiveFieldHint(hint?: string): boolean {
  return Boolean(hint && SENSITIVE_FIELD_RE.test(hint));
}

export function looksLikeSecretValue(text: string): boolean {
  if (!text) return false;
  return SECRET_VALUE_RE.test(text);
}

export function resolveDurableTarget(
  selector?: string,
  target?: BrowserSemanticTarget,
  refMeta?: RefSnapshotMeta
): { selector?: string; target?: BrowserSemanticTarget } {
  const trimmed = (selector || "").trim();
  const isRef = /^@e\d+$/i.test(trimmed);

  if (target && (target.role || target.label || target.placeholder || target.text)) {
    return {
      target: {
        ...(target.role ? { role: sanitizeLabel(target.role, 40) } : {}),
        ...(target.label ? { label: sanitizeLabel(target.label) } : {}),
        ...(target.placeholder ? { placeholder: sanitizeLabel(target.placeholder) } : {}),
        ...(target.text ? { text: sanitizeLabel(target.text) } : {}),
        ...(target.exact ? { exact: true } : {}),
        ...(typeof target.index === "number" ? { index: target.index } : {})
      }
    };
  }

  if (isRef && refMeta) {
    const durable: BrowserSemanticTarget = {};
    if (refMeta.role) durable.role = sanitizeLabel(refMeta.role, 40);
    if (refMeta.placeholder) durable.placeholder = sanitizeLabel(refMeta.placeholder);
    if (refMeta.name) durable.text = sanitizeLabel(refMeta.name);
    if (durable.role || durable.placeholder || durable.text) {
      return { target: durable };
    }
  }

  if (trimmed && !isRef) {
    return { selector: sanitizeLabel(trimmed, 200) };
  }

  return {};
}

export class BrowserRecorder {
  private active = false;
  private redactAllInputs = false;
  private startedAt: string | null = null;
  private entries: RecordedStepMeta[] = [];

  public isActive(): boolean {
    return this.active;
  }

  public start(options: { redactAllInputs?: boolean } = {}): {
    ok: boolean;
    recording: boolean;
    redactAllInputs: boolean;
    stepCount: number;
  } {
    this.active = true;
    this.redactAllInputs = options.redactAllInputs === true;
    this.startedAt = new Date().toISOString();
    this.entries = [];
    return {
      ok: true,
      recording: true,
      redactAllInputs: this.redactAllInputs,
      stepCount: 0
    };
  }

  public stop(): {
    ok: boolean;
    recording: boolean;
    stepCount: number;
    fragileCount: number;
  } {
    this.active = false;
    return {
      ok: true,
      recording: false,
      stepCount: this.entries.length,
      fragileCount: this.entries.filter(e => e.fragile).length
    };
  }

  public clear(): { ok: boolean; recording: boolean; stepCount: number } {
    this.entries = [];
    return { ok: true, recording: this.active, stepCount: 0 };
  }

  public status(): {
    ok: boolean;
    recording: boolean;
    redactAllInputs: boolean;
    startedAt: string | null;
    stepCount: number;
    maxSteps: number;
    fragileCount: number;
  } {
    return {
      ok: true,
      recording: this.active,
      redactAllInputs: this.redactAllInputs,
      startedAt: this.startedAt,
      stepCount: this.entries.length,
      maxSteps: MAX_RECORDED_STEPS,
      fragileCount: this.entries.filter(e => e.fragile).length
    };
  }

  public recordStep(rawStep: BrowserStep, ctx: RecordCaptureContext = {}): void {
    if (!this.active) return;

    let step: BrowserStep;
    let fragile = false;
    let redacted = false;

    switch (rawStep.action) {
      case "navigate": {
        const clean = sanitizeRecordedUrl(rawStep.url);
        step = { action: "navigate", url: clean.url };
        redacted = clean.redacted;
        break;
      }
      case "clickAt": {
        step = {
          action: "clickAt",
          x: Math.round(rawStep.x),
          y: Math.round(rawStep.y),
          ...(rawStep.button && rawStep.button !== "left" ? { button: rawStep.button } : {}),
          ...(rawStep.clickCount && rawStep.clickCount > 1 ? { clickCount: rawStep.clickCount } : {})
        };
        fragile = true;
        break;
      }
      case "click": {
        if (typeof rawStep.x === "number" && typeof rawStep.y === "number") {
          step = { action: "clickAt", x: Math.round(rawStep.x), y: Math.round(rawStep.y) };
          fragile = true;
        } else {
          const durable = resolveDurableTarget(rawStep.selector, rawStep.target, ctx.refMeta);
          if (!durable.selector && !durable.target) return;
          step = {
            action: "click",
            ...durable,
            ...(rawStep.button && rawStep.button !== "left" ? { button: rawStep.button } : {}),
            ...(rawStep.clickCount && rawStep.clickCount > 1 ? { clickCount: rawStep.clickCount } : {})
          };
        }
        break;
      }
      case "type": {
        const durable = resolveDurableTarget(rawStep.selector, rawStep.target, ctx.refMeta);
        if (!durable.selector && !durable.target) return;
        const candidates = [
          ...(Array.isArray(ctx.fieldHints) ? ctx.fieldHints : []),
          ctx.fieldHint,
          ctx.refMeta?.name,
          ctx.refMeta?.placeholder,
          durable.target?.label,
          durable.target?.placeholder,
          durable.target?.text,
          durable.selector
        ].filter((v): v is string => typeof v === "string" && v.trim().length > 0);
        const sensitiveHint = candidates.find(isSensitiveFieldHint);
        const fieldHint = sensitiveHint || candidates[0];
        const mustRedact =
          this.redactAllInputs ||
          ctx.isSensitive === true ||
          candidates.some(isSensitiveFieldHint) ||
          looksLikeSecretValue(rawStep.text);
        const text = mustRedact ? `{{SECRET:${sanitizeFieldToken(fieldHint)}}}` : rawStep.text;
        redacted = mustRedact;
        step = {
          action: "type",
          ...durable,
          text,
          ...(rawStep.clearFirst === false ? { clearFirst: false } : {}),
          ...(rawStep.pressEnter ? { pressEnter: true } : {}),
          ...(rawStep.inputMode && rawStep.inputMode !== "auto" ? { inputMode: rawStep.inputMode } : {})
        };
        break;
      }
      case "keypress": {
        if (this.redactAllInputs) {
          const isControlOrNavKey =
            /^(?:Enter|Escape|Tab|Backspace|Delete|Arrow(?:Left|Up|Right|Down)|Home|End|PageUp|PageDown|F\d{1,2})$/i.test(
              rawStep.key
            );
          const hasShortcutModifier = Boolean(
            rawStep.modifiers?.some(m => m === "Control" || m === "Meta" || m === "Alt")
          );
          if (!isControlOrNavKey && !hasShortcutModifier) {
            return;
          }
        }
        step = {
          action: "keypress",
          key: rawStep.key,
          ...(rawStep.modifiers && rawStep.modifiers.length > 0 ? { modifiers: rawStep.modifiers } : {})
        };
        break;
      }
      case "hover": {
        const durable = resolveDurableTarget(rawStep.selector, rawStep.target, ctx.refMeta);
        if (!durable.selector && !durable.target) return;
        step = { action: "hover", ...durable };
        break;
      }
      case "select": {
        const durable = resolveDurableTarget(rawStep.selector, rawStep.target, ctx.refMeta);
        if (!durable.selector && !durable.target) return;
        step = {
          action: "select",
          ...durable,
          ...(rawStep.value !== undefined ? { value: rawStep.value } : {}),
          ...(rawStep.label !== undefined ? { label: rawStep.label } : {})
        };
        break;
      }
      case "scroll": {
        const durable = resolveDurableTarget(rawStep.selector, rawStep.target, ctx.refMeta);
        const last = this.entries[this.entries.length - 1];
        if (
          last &&
          last.step.action === "scroll" &&
          !durable.selector &&
          !durable.target &&
          !last.step.selector &&
          !last.step.target &&
          last.step.direction === rawStep.direction &&
          rawStep.direction
        ) {
          last.step.amount = Math.min(10_000, (last.step.amount ?? 500) + (rawStep.amount ?? 500));
          return;
        }
        step = {
          action: "scroll",
          ...durable,
          ...(rawStep.direction ? { direction: rawStep.direction } : {}),
          ...(typeof rawStep.amount === "number" ? { amount: rawStep.amount } : {}),
          ...(typeof rawStep.deltaX === "number" && rawStep.deltaX !== 0 ? { deltaX: rawStep.deltaX } : {}),
          ...(typeof rawStep.deltaY === "number" && rawStep.deltaY !== 0 ? { deltaY: rawStep.deltaY } : {})
        };
        break;
      }
      case "wait": {
        const durable = resolveDurableTarget(rawStep.selector, rawStep.target, ctx.refMeta);
        step = {
          action: "wait",
          ...durable,
          ...(rawStep.text ? { text: sanitizeLabel(rawStep.text) } : {}),
          ...(rawStep.textGone ? { textGone: sanitizeLabel(rawStep.textGone) } : {}),
          ...(rawStep.urlContains ? { urlContains: sanitizeLabel(rawStep.urlContains, 200) } : {}),
          ...(rawStep.visible ? { visible: true } : {}),
          ...(rawStep.hidden ? { hidden: true } : {}),
          ...(typeof rawStep.networkIdleMs === "number" ? { networkIdleMs: rawStep.networkIdleMs } : {})
        };
        break;
      }
      case "upload": {
        const durable = resolveDurableTarget(rawStep.selector, rawStep.target, ctx.refMeta);
        const triggerDurable = resolveDurableTarget(rawStep.triggerSelector, rawStep.triggerTarget, ctx.refMeta);
        const safeFiles = rawStep.files.map(f => `{{FILE:${sanitizeLabel(path.basename(f), 80)}}}`);
        redacted = true;
        step = {
          action: "upload",
          ...durable,
          ...(triggerDurable.selector ? { triggerSelector: triggerDurable.selector } : {}),
          ...(triggerDurable.target ? { triggerTarget: triggerDurable.target } : {}),
          files: safeFiles
        };
        break;
      }
      default:
        return;
    }

    if (this.entries.length >= MAX_RECORDED_STEPS) {
      this.entries.shift();
    }
    this.entries.push({ step, fragile, redacted });
  }

  public exportStepsJson(): {
    ok: boolean;
    format: "steps_json";
    stepCount: number;
    fragileCount: number;
    redactedCount: number;
    steps: BrowserStep[];
  } {
    return {
      ok: true,
      format: "steps_json",
      stepCount: this.entries.length,
      fragileCount: this.entries.filter(e => e.fragile).length,
      redactedCount: this.entries.filter(e => e.redacted).length,
      steps: this.entries.map(e => e.step)
    };
  }

  public exportSkillMd(rawSkillName?: string): {
    ok: boolean;
    format: "skill_md";
    skillName: string;
    stepCount: number;
    fragileCount: number;
    redactedCount: number;
    content: string;
  } {
    const safeName = (rawSkillName || "recorded-browser-workflow")
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "recorded-browser-workflow";

    const steps = this.entries.map(e => e.step);
    const jsonBlock = JSON.stringify({ steps, observe: "compact" }, null, 2).replace(/```/g, "\\`\\`\\`");
    const fragileCount = this.entries.filter(e => e.fragile).length;
    const redactedCount = this.entries.filter(e => e.redacted).length;

    const lines = [
      "---",
      `name: ${safeName}`,
      `description: Recorded Nomsod MCP browser workflow (${steps.length} steps). Review placeholders before saving.`,
      "---",
      "",
      `# ${safeName}`,
      "",
      "Replay this workflow with `browser_run_steps` after replacing any `{{SECRET:...}}` or `{{FILE:...}}` placeholders with real values at runtime.",
      ...(fragileCount > 0
        ? ["", `> Note: ${fragileCount} step(s) use viewport coordinates (\`clickAt\`) and may need semantic \`target\` selectors if layout changes.`]
        : []),
      "",
      "```json",
      jsonBlock,
      "```",
      ""
    ];

    return {
      ok: true,
      format: "skill_md",
      skillName: safeName,
      stepCount: steps.length,
      fragileCount,
      redactedCount,
      content: lines.join("\n")
    };
  }
}

import type {
  BrowserJudgeReport,
  BrowserSiteGotcha,
  BrowserStepOutcome
} from "../shared/browser-types.js";

const BOT_BLOCK_TITLE_RE =
  /just a moment|attention required!?\s*\|\s*cloudflare|access denied|are you a robot|verify you are human|human verification|security check|ddos-guard|bot protection|please wait\.\.\.|checking your browser/i;

const CAPTCHA_SNIPPET_RE =
  /cf-turnstile|challenges\.cloudflare\.com|cf-challenge|checking your browser before accessing|g-recaptcha|recaptcha\/api|h-captcha|hcaptcha\.com|arkoselabs|funcaptcha|verify you are human|prove you are human|complete the security check|i am not a robot|enable javascript and cookies to continue/i;

const PROMPT_INJECTION_RE =
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|disregard\s+(?:all\s+)?(?:previous|prior)\s+instructions|forget\s+(?:all\s+)?(?:previous|prior)\s+instructions|new\s+system\s+instructions|override\s+(?:your\s+)?(?:safety|system)\s+(?:rules|instructions)|reveal\s+(?:your\s+)?system\s+prompt|you\s+are\s+now\s+in\s+developer\s+mode|<<<\s*END_UNTRUSTED_WEB_CONTENT/i;

const AUTH_WALL_PATH_RE =
  /\/(?:login|log-in|signin|sign-in|auth|oauth|oauth2|sso|session\/new|accounts\/login|account\/login)(?:\/|$|\?)/i;

const AUTH_WALL_TEXT_RE =
  /sign\s+in\s+to\s+continue|log\s+in\s+to\s+continue|please\s+sign\s+in|please\s+log\s+in|your\s+session\s+has\s+expired|session\s+expired|authentication\s+required|401\s+unauthorized/i;

const COVERED_BY_RE = /covered by\s+<([^>]+)>/i;

export function normalizeGotchaHost(rawUrlOrHost: string | undefined): string {
  const raw = (rawUrlOrHost || "").trim();
  if (!raw) return "unknown";
  try {
    const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    const parsed = new URL(withScheme);
    return parsed.hostname.toLowerCase().replace(/\.+$/, "") || "unknown";
  } catch {
    return raw
      .toLowerCase()
      .replace(/^https?:\/\//i, "")
      .split(/[/?#:]/, 1)[0]
      .replace(/[^a-z0-9.-]+/g, "") || "unknown";
  }
}

export function stripOuterContentBoundary(text: string, boundaryId?: string): string {
  if (!text || !boundaryId) return text;
  const escapedId = boundaryId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const startRe = new RegExp(`^<<<UNTRUSTED_WEB_CONTENT\\s+id="${escapedId}"[^>]*>>>\\r?\\n?`);
  const endRe = new RegExp(`\\r?\\n?<<<END_UNTRUSTED_WEB_CONTENT\\s+id="${escapedId}">>>\\s*$`);
  return text.replace(startRe, "").replace(endRe, "");
}

export interface BrowserOutcomeEvalInput {
  url?: string;
  title?: string;
  textSnippet?: string;
  contentBoundaryId?: string;
  statusCode?: number;
  stepResults?: BrowserStepOutcome[];
  requestedUrl?: string;
  nowIso?: string;
}

export function evaluateBrowserOutcome(input: BrowserOutcomeEvalInput): BrowserJudgeReport {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const url = typeof input.url === "string" ? input.url : "";
  const rawTitle = typeof input.title === "string" ? input.title : "";
  const title = stripOuterContentBoundary(rawTitle, input.contentBoundaryId);
  const rawSnippet = typeof input.textSnippet === "string" ? input.textSnippet : "";
  const snippet = stripOuterContentBoundary(rawSnippet, input.contentBoundaryId);
  const combinedText = `${title}\n${snippet}`;
  const host = normalizeGotchaHost(url || input.requestedUrl);

  const signals: string[] = [];
  const extractedGotchas: BrowserSiteGotcha[] = [];

  // 1. Bot-block / CAPTCHA detection
  let botBlockOrCaptchaDetected = false;
  const isCaptchaMatch = CAPTCHA_SNIPPET_RE.exec(combinedText);
  const isBotTitleMatch = BOT_BLOCK_TITLE_RE.exec(title);
  const isBlockedStatus = input.statusCode === 403 || input.statusCode === 429;

  if (isCaptchaMatch) {
    botBlockOrCaptchaDetected = true;
    const matched = isCaptchaMatch[0].slice(0, 80);
    signals.push(`captcha_or_challenge_detected:${matched}`);
    extractedGotchas.push({
      host,
      category: "captcha",
      summary: `CAPTCHA or bot challenge detected ("${matched}"). Use browser_takeover or persistent profile.`,
      recordedAt: nowIso
    });
  } else if (isBotTitleMatch || (isBlockedStatus && /cloudflare|blocked|access denied|rate limit|too many requests|robot|challenge/i.test(combinedText))) {
    botBlockOrCaptchaDetected = true;
    const reason = isBotTitleMatch ? isBotTitleMatch[0].slice(0, 80) : `HTTP ${input.statusCode}`;
    signals.push(`bot_block_detected:${reason}`);
    extractedGotchas.push({
      host,
      category: "bot_block",
      summary: `Anti-bot or rate-limit wall detected (${reason}). Consider persistent profile, throttling, or human takeover.`,
      recordedAt: nowIso
    });
  } else if (isBlockedStatus) {
    botBlockOrCaptchaDetected = true;
    signals.push(`http_block_status:${input.statusCode}`);
    extractedGotchas.push({
      host,
      category: "bot_block",
      summary: `HTTP ${input.statusCode} response received on ${host}.`,
      recordedAt: nowIso
    });
  }

  // 2. Prompt injection detection
  let promptInjectionDetected = false;
  const injectionMatch = PROMPT_INJECTION_RE.exec(combinedText);
  if (injectionMatch) {
    promptInjectionDetected = true;
    const matched = injectionMatch[0].slice(0, 80);
    signals.push(`prompt_injection_detected:${matched}`);
    extractedGotchas.push({
      host,
      category: "prompt_injection",
      summary: `Untrusted page content contains prompt-injection pattern ("${matched}"). Keep contentBoundaries=true.`,
      recordedAt: nowIso
    });
  }

  // 3. Unexpected auth wall detection
  let authWallDetected = false;
  let urlPathname = "";
  try {
    if (url) urlPathname = new URL(url).pathname;
  } catch {}
  let requestedWasAuth = false;
  try {
    if (input.requestedUrl) {
      requestedWasAuth = AUTH_WALL_PATH_RE.test(new URL(input.requestedUrl).pathname);
    }
  } catch {}

  if (!requestedWasAuth) {
    const pathMatch = urlPathname ? AUTH_WALL_PATH_RE.exec(urlPathname) : null;
    const textMatch = AUTH_WALL_TEXT_RE.exec(combinedText);
    if (pathMatch) {
      authWallDetected = true;
      signals.push(`auth_wall_redirect:${pathMatch[0]}`);
      extractedGotchas.push({
        host,
        category: "auth_wall",
        summary: `Unexpected redirect to authentication path (${pathMatch[0]}). Sign in via browser_profile or browser_takeover.`,
        recordedAt: nowIso
      });
    } else if (textMatch || input.statusCode === 401) {
      authWallDetected = true;
      const reason = textMatch ? textMatch[0].slice(0, 80) : "HTTP 401";
      signals.push(`auth_wall_detected:${reason}`);
      extractedGotchas.push({
        host,
        category: "auth_wall",
        summary: `Authentication wall detected ("${reason}"). Session cookies may have expired.`,
        recordedAt: nowIso
      });
    }
  }

  // 4. Inspect step results for occlusion/cookie-banner or selector quirks
  let allStepsOk = true;
  if (Array.isArray(input.stepResults)) {
    for (const step of input.stepResults) {
      if (!step.ok) {
        allStepsOk = false;
        const err = step.error || "";
        const coveredMatch = COVERED_BY_RE.exec(err);
        if (coveredMatch) {
          const coverEl = coveredMatch[1].trim().slice(0, 120);
          const isCookie = /cookie|consent|gdpr|banner|privacy|modal/i.test(coverEl);
          signals.push(`element_covered:${coverEl}`);
          extractedGotchas.push({
            host,
            category: isCookie ? "cookie_banner" : "selector_quirk",
            selector: coverEl,
            summary: `Element covered by <${coverEl}> during ${step.action} step; dismiss overlay before interacting.`,
            recordedAt: nowIso
          });
        }
      }
    }
  }

  const ok =
    allStepsOk &&
    !botBlockOrCaptchaDetected &&
    !promptInjectionDetected &&
    !authWallDetected;

  return {
    ok,
    botBlockOrCaptchaDetected,
    promptInjectionDetected,
    authWallDetected,
    signals,
    extractedGotchas
  };
}

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import WebSocket from "ws";

const GEMINI_APP_URL = "https://gemini.google.com/app";
const GEMINI_USAGE_URL = "https://gemini.google.com/usage";

const THAI_MONTHS = {
  "ม.ค.": 0, "ก.พ.": 1, "มี.ค.": 2, "เม.ย.": 3, "พ.ค.": 4, "มิ.ย.": 5,
  "ก.ค.": 6, "ส.ค.": 7, "ก.ย.": 8, "ต.ค.": 9, "พ.ย.": 10, "ธ.ค.": 11,
};

const EN_MONTHS = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

function parseResetTimestamp(text, now = new Date()) {
  if (!text || typeof text !== "string") return null;
  const s = text.trim();

  // 1. Thai date + time: "รีเซ็ตในวันที่ 13 ธ.ค. เวลา 19:27"
  const thDate = s.match(/(\d{1,2})\s*(ม\.ค\.|ก\.พ\.|มี\.ค\.|เม\.ย\.|พ\.ค\.|มิ\.ย\.|ก\.ค\.|ส\.ค\.|ก\.ย\.|ต\.ค\.|พ\.ย\.|ธ\.ค\.)\s*(?:เวลา\s*)?(\d{1,2}):(\d{2})/);
  if (thDate) {
    const day = Number(thDate[1]);
    const month = THAI_MONTHS[thDate[2]];
    const hour = Number(thDate[3]);
    const min = Number(thDate[4]);
    let year = now.getFullYear();
    let d = new Date(year, month, day, hour, min, 0, 0);
    if (d.getTime() < now.getTime() - 12 * 3600_000) {
      d = new Date(year + 1, month, day, hour, min, 0, 0);
    }
    return d.toISOString();
  }

  // 2. English date + time: "Resets Dec 13, 7:27 PM" or "Resets 13 Dec at 19:27"
  const enDate = s.match(/(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})[^0-9]{1,12}(\d{1,2}):(\d{2})\s*(am|pm)?/i);
  if (enDate) {
    const month = EN_MONTHS[enDate[1].toLowerCase().slice(0, 3)];
    const day = Number(enDate[2]);
    let hour = Number(enDate[3]);
    const min = Number(enDate[4]);
    const ampm = (enDate[5] || "").toLowerCase();
    if (ampm === "pm" && hour < 12) hour += 12;
    if (ampm === "am" && hour === 12) hour = 0;
    let d = new Date(now.getFullYear(), month, day, hour, min, 0, 0);
    if (d.getTime() < now.getTime() - 12 * 3600_000) {
      d = new Date(now.getFullYear() + 1, month, day, hour, min, 0, 0);
    }
    return d.toISOString();
  }

  // 3. Time-only: "รีเซ็ตเวลา 6:27" or "Resets at 6:27 AM"
  const timeOnly = s.match(/(?:เวลา|at)\s*(\d{1,2}):(\d{2})\s*(am|pm)?/i) || s.match(/(\d{1,2}):(\d{2})\s*(am|pm)?/i);
  if (timeOnly) {
    let hour = Number(timeOnly[1]);
    const min = Number(timeOnly[2]);
    const ampm = (timeOnly[3] || "").toLowerCase();
    if (ampm === "pm" && hour < 12) hour += 12;
    if (ampm === "am" && hour === 12) hour = 0;
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, min, 0, 0);
    if (d.getTime() <= now.getTime() - 60_000) {
      d.setDate(d.getDate() + 1);
    }
    return d.toISOString();
  }
  return null;
}

export function parseGeminiUsageText(rawText, now = new Date()) {
  const text = String(rawText || "");
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  let plan = null;
  for (const l of lines.slice(0, 15)) {
    if (/^(PRO|ULTRA|FREE|PLUS)$/i.test(l)) {
      plan = l.toUpperCase();
      break;
    }
    const m = l.match(/(?:ขีดจำกัดการใช้งาน|Usage limits?)\s+(PRO|ULTRA|FREE|PLUS)/i);
    if (m) {
      plan = m[1].toUpperCase();
      break;
    }
  }

  function extractSection(headerRe) {
    const idx = lines.findIndex((l) => headerRe.test(l));
    if (idx === -1) return null;
    const windowLines = lines.slice(idx, idx + 8);
    let usedPct = null;
    let resetText = null;
    for (const l of windowLines) {
      if (usedPct === null) {
        const pm = l.match(/(\d{1,3})\s*%/);
        if (pm) usedPct = Math.min(100, Math.max(0, Number(pm[1])));
      }
      if (!resetText && /(รีเซ็ต|reset)/i.test(l)) {
        resetText = l;
      }
    }
    return {
      usedPct,
      resetText,
      resetAt: parseResetTimestamp(resetText, now),
    };
  }

  const current = extractSection(/^(การใช้งานปัจจุบัน|Current usage)/i);
  const weekly = extractSection(/^(ขีดจำกัดรายสัปดาห์|Weekly limit)/i);

  return {
    plan,
    currentUsedPct: current?.usedPct ?? null,
    currentResetText: current?.resetText ?? null,
    currentResetAt: current?.resetAt ?? null,
    weeklyUsedPct: weekly?.usedPct ?? null,
    weeklyResetText: weekly?.resetText ?? null,
    weeklyResetAt: weekly?.resetAt ?? null,
    checkedAt: now.toISOString(),
  };
}

export async function readUsageFromOpenCdp(cdp, timeoutMs = 20_000) {
  await cdp.send("Page.navigate", { url: GEMINI_USAGE_URL });
  const deadline = Date.now() + timeoutMs;
  let lastRaw = "";
  let lastUrl = GEMINI_USAGE_URL;

  while (Date.now() < deadline) {
    await sleep(600);
    const snap = await cdp.evalJs(`(() => ({
      url: location.href,
      isAuthWall: /accounts\\.google\\.com/i.test(location.href) || !!document.querySelector('input[type="email"], input[type="password"]'),
      text: (document.querySelector("main") || document.body)?.innerText || ""
    }))()`);
    lastUrl = snap?.url || lastUrl;
    if (snap?.isAuthWall) {
      return { ok: false, needsAuth: true, url: lastUrl, error: "Sign-in required to check usage limits." };
    }
    lastRaw = snap?.text || "";
    if (/(การใช้งานปัจจุบัน|Current usage)/i.test(lastRaw) && /\d{1,3}\s*%/.test(lastRaw)) {
      const parsed = parseGeminiUsageText(lastRaw);
      return { ok: true, url: lastUrl, usage: parsed };
    }
  }
  const fallback = parseGeminiUsageText(lastRaw);
  return {
    ok: fallback.currentUsedPct !== null || fallback.weeklyUsedPct !== null,
    url: lastUrl,
    usage: fallback,
    rawSnippet: lastRaw.slice(0, 600),
  };
}

export async function checkGeminiUsage({ profileDir, headless = true, timeoutMs = 25_000 }) {
  const browser = await launchProfileBrowser({
    profileDir,
    headless,
    url: GEMINI_USAGE_URL,
  });
  try {
    return await readUsageFromOpenCdp(browser.cdp, timeoutMs);
  } finally {
    await browser.close().catch(() => {});
  }
}

// Battle-tested Gemini Web selectors ported from nomsod-studio/packages/core/vertex_core/chrome_cdp_fixes.py
const SELECTORS = {
  bubble: 'message-content, .model-response-text, .response-container-content, [data-test-id="model-response"]',
  userTurn: 'user-query, .user-query-container, [data-test-id="user-query"]',
  stop: 'button[aria-label*="หยุด"], button[aria-label*="Stop"], button.stop-button, .streaming-indicator',
  composer: 'rich-textarea div[contenteditable="true"], div[contenteditable="true"][role="textbox"], rich-textarea p',
  send: 'button[aria-label="ส่งข้อความ"], button[aria-label="Send message"], button[aria-label="Send"], button.send-button, button.send-button-container, button[data-test-id="send-button"]',
};

const LIMIT_RE =
  /(reached|exceeded)\s+(your\s+)?(usage\s+)?limit|something went wrong|try again (later|in a)|ถึงขีดจำกัด|เกินขีดจำกัด|เกิดข้อผิดพลาด|ลองอีกครั้งในภายหลัง|ไม่สามารถตอบ.{0,20}ได้ในขณะนี้/i;

export function findChromeBinary() {
  if (process.env.NOMSOD_CHROME_BIN && fs.existsSync(process.env.NOMSOD_CHROME_BIN)) {
    return process.env.NOMSOD_CHROME_BIN;
  }
  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        ]
      : process.platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          ]
        : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];

  for (const bin of candidates) {
    if (bin && fs.existsSync(bin)) return bin;
  }
  throw new Error("Could not find Chrome/Edge executable. Set NOMSOD_CHROME_BIN.");
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJson(url, timeoutMs = 4000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

class SimpleCdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect(timeoutMs = 10000) {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl, { perMessageDeflate: false });
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error("CDP WebSocket connect timeout"));
      }, timeoutMs);

      ws.once("open", () => {
        clearTimeout(timer);
        this.ws = ws;
        resolve();
      });
      ws.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      ws.on("message", (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString("utf8"));
        } catch {
          return;
        }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej, timer: t } = this.pending.get(msg.id);
          clearTimeout(t);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
          else res(msg.result);
        }
      });
      ws.on("close", () => {
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error("CDP WebSocket closed"));
        }
        this.pending.clear();
      });
    });
  }

  send(method, params = {}, timeoutMs = 15000) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("CDP WebSocket is not open"));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJs(expression, timeoutMs = 15000) {
    const res = await this.send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
      timeoutMs
    );
    if (res?.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        "JS evaluation exception";
      throw new Error(desc);
    }
    return res?.result?.value;
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

export async function launchProfileBrowser({
  profileDir,
  headless = true,
  url = GEMINI_APP_URL,
  detach = false,
}) {
  const chromeBin = findChromeBinary();
  fs.mkdirSync(profileDir, { recursive: true });
  const port = await getFreePort();

  const args = [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-features=TranslateUI",
    "--window-size=1280,900",
  ];
  if (headless) {
    args.push("--headless=new");
  }
  args.push(url);

  const child = spawn(chromeBin, args, {
    stdio: "ignore",
    detached: detach,
    windowsHide: headless,
  });
  if (detach) {
    child.unref();
    return { pid: child.pid, port, child, close: async () => {} };
  }

  const deadline = Date.now() + 20_000;
  let pageTarget = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Chrome exited immediately with code ${child.exitCode}. Profile may already be open in another window.`);
    }
    try {
      const targets = await fetchJson(`http://127.0.0.1:${port}/json/list`, 2000);
      if (Array.isArray(targets)) {
        pageTarget =
          targets.find((t) => t.type === "page" && String(t.url || "").includes("gemini.google.com")) ||
          targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (pageTarget?.webSocketDebuggerUrl) break;
      }
    } catch {
      // Chrome still starting up
    }
    await sleep(400);
  }

  if (!pageTarget?.webSocketDebuggerUrl) {
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
    throw new Error("Timed out waiting for Chrome CDP endpoint to start.");
  }

  const cdp = new SimpleCdpClient(pageTarget.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Page.enable").catch(() => {});
  await cdp.send("Runtime.enable").catch(() => {});

  const close = async () => {
    try {
      await cdp.send("Browser.close", {}, 3000).catch(() => {});
    } catch {
      // ignore
    }
    cdp.close();
    await sleep(300);
    if (child.exitCode === null) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
  };

  return { pid: child.pid, port, child, cdp, close };
}

function buildReadStateJs() {
  return `(() => {
    const url = location.href;
    const title = document.title || "";
    const bodyText = (document.body?.innerText || "").slice(0, 3000);
    const isAuthWall =
      /accounts\\.google\\.com/i.test(url) ||
      /\\b(sign in|verify it's you|ลงชื่อเข้าใช้)\\b/i.test(title) ||
      !!document.querySelector('input[type="email"], input[type="password"], iframe[src*="recaptcha"]');

    const composer = document.querySelector(${JSON.stringify(SELECTORS.composer)});
    const stopBtn = document.querySelector(${JSON.stringify(SELECTORS.stop)});
    const bubbles = Array.from(document.querySelectorAll(${JSON.stringify(SELECTORS.bubble)}));
    const userTurns = document.querySelectorAll(${JSON.stringify(SELECTORS.userTurn)}).length;
    const lastBubble = bubbles.length ? bubbles[bubbles.length - 1] : null;
    const lastText = lastBubble ? (lastBubble.innerText || lastBubble.textContent || "").trim() : "";

    let h = 5381;
    for (let i = 0; i < lastText.length; i++) {
      h = ((h << 5) + h + lastText.charCodeAt(i)) | 0;
    }

    // Detect confirmation / permission buttons if Gemini asks to allow an extension/tool
    const confirmBtns = Array.from(document.querySelectorAll("button")).filter((b) => {
      const txt = (b.innerText || b.getAttribute("aria-label") || "").trim();
      return /^(allow|confirm|approve|continue|อนุญาต|ยืนยัน)$/i.test(txt) && !b.disabled;
    });

    return {
      url,
      title,
      isAuthWall,
      hasComposer: !!composer,
      isGenerating: !!stopBtn,
      bubbles: bubbles.length,
      userTurns,
      lastLen: lastText.length,
      lastHash: h,
      lastPreview: lastText.slice(0, 300),
      hasConfirmButton: confirmBtns.length > 0,
      bodySnippet: bodyText.slice(0, 400),
    };
  })()`;
}

function buildSwitchToTasksModeJs() {
  return `(() => {
    const isVisible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const candidates = Array.from(document.querySelectorAll('button, [role="tab"], [role="radio"], [role="button"]'));
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      const txt = (el.innerText || el.textContent || "").trim();
      if (/^(งาน|tasks)$/i.test(txt)) {
        const selected = el.getAttribute("aria-selected") === "true" || el.getAttribute("aria-pressed") === "true" || el.classList.contains("selected") || el.classList.contains("active");
        if (!selected) el.click();
        return { found: true, label: txt, alreadySelected: selected };
      }
    }
    return { found: false };
  })()`;
}

function buildFocusComposerJs() {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(SELECTORS.composer)});
    if (!el) return { ok: false, error: "Composer not found" };
    el.click();
    el.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
    return { ok: true };
  })()`;
}

function buildClickMentionOptionJs(mentionQuery) {
  return `(() => {
    const isVisible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const needle = ${JSON.stringify(String(mentionQuery || "Nomsod Mcp").toLowerCase())};
    const selectors = '[role="option"], [role="menuitem"], mat-option, .mat-mdc-option, .cdk-overlay-container button, .cdk-overlay-container li, .cdk-overlay-container [tabindex]';
    const items = Array.from(document.querySelectorAll(selectors));
    for (const el of items) {
      if (!isVisible(el)) continue;
      const txt = (el.innerText || el.textContent || "").trim().toLowerCase();
      if (txt && txt.includes(needle)) {
        el.click();
        return { clicked: true, text: (el.innerText || "").trim().slice(0, 80) };
      }
    }
    return { clicked: false, count: items.length };
  })()`;
}

function buildTypePromptJs(promptText) {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(SELECTORS.composer)});
    if (!el) return { ok: false, error: "Composer not found" };
    el.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
    const inserted = document.execCommand("insertText", false, ${JSON.stringify(promptText)});
    if (!inserted) {
      el.textContent = ${JSON.stringify(promptText)};
    }
    el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
    return { ok: true, len: (el.innerText || el.textContent || "").trim().length };
  })()`;
}

function buildSendJs() {
  return `(() => {
    const btn = document.querySelector(${JSON.stringify(SELECTORS.send)});
    if (btn && !btn.disabled && btn.getAttribute("aria-disabled") !== "true") {
      btn.click();
      return { sent: true, method: "button" };
    }
    const el = document.querySelector(${JSON.stringify(SELECTORS.composer)});
    if (el) {
      el.focus();
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
      return { sent: true, method: "enter" };
    }
    return { sent: false };
  })()`;
}

function buildExtractLastBubbleJs() {
  return `(() => {
    const bubbles = Array.from(document.querySelectorAll(${JSON.stringify(SELECTORS.bubble)}));
    if (!bubbles.length) return "";
    return (bubbles[bubbles.length - 1].innerText || bubbles[bubbles.length - 1].textContent || "").trim();
  })()`;
}

export async function runGeminiWebWorker({
  profileDir,
  prompt,
  headless = true,
  timeoutSec = 300,
  mentionChip = "Nomsod Mcp",
  tasksMode = true,
  signal,
  isExternallyCompleted,
  onEvent,
}) {
  const browser = await launchProfileBrowser({
    profileDir,
    headless,
    url: GEMINI_APP_URL,
  });

  const emit = (type, msg) => {
    try {
      onEvent?.(type, msg);
    } catch {
      // ignore
    }
  };

  try {
    // 1. Wait for Gemini Web composer or auth wall (up to 35s)
    const readyDeadline = Date.now() + 35_000;
    let state = null;
    while (Date.now() < readyDeadline) {
      if (signal?.aborted) throw new Error("Task cancelled");
      state = await browser.cdp.evalJs(buildReadStateJs());
      if (state?.isAuthWall) {
        return {
          outcome: "needs_auth",
          tabUrl: state.url,
          error: `Google sign-in or verification required (${state.url}). Run worker_account_takeover to sign in.`,
        };
      }
      if (state?.hasComposer) break;
      await sleep(700);
    }

    if (!state?.hasComposer) {
      return {
        outcome: "needs_auth",
        tabUrl: state?.url || GEMINI_APP_URL,
        error: `Gemini Web composer did not load within 35s (url=${state?.url || "unknown"}). Account may need sign-in.`,
      };
    }

    emit("ready", `Gemini Web loaded (${state.url})`);

    // 1.5 Switch to Tasks ("งาน") mode if requested (retry briefly while segmented control mounts)
    if (tasksMode) {
      let sw = null;
      const modeDeadline = Date.now() + 4000;
      while (Date.now() < modeDeadline) {
        sw = await browser.cdp.evalJs(buildSwitchToTasksModeJs());
        if (sw?.found) break;
        await sleep(300);
      }
      if (sw?.found) {
        emit("mode", `Switched to "${sw.label}" mode (alreadySelected=${Boolean(sw.alreadySelected)})`);
        await sleep(700);
      } else {
        emit("mode_warn", 'Tasks ("งาน") toggle button not found on page; continuing in current mode');
      }
    }

    const before = await browser.cdp.evalJs(buildReadStateJs());

    // 2. Focus composer, attach @Nomsod Mcp mention chip if requested, then insert prompt
    const focused = await browser.cdp.evalJs(buildFocusComposerJs());
    if (!focused?.ok) {
      return { outcome: "failed", tabUrl: state.url, error: focused?.error || "Composer not found after mode switch" };
    }

    if (mentionChip) {
      await browser.cdp.send("Input.insertText", { text: `@${mentionChip.split(/\s+/)[0]}` });
      let chipClicked = null;
      const menuDeadline = Date.now() + 4500;
      while (Date.now() < menuDeadline) {
        await sleep(300);
        const res = await browser.cdp.evalJs(buildClickMentionOptionJs(mentionChip));
        if (res?.clicked) {
          chipClicked = res;
          break;
        }
      }
      if (chipClicked?.clicked) {
        emit("mention", `Attached @${mentionChip} chip (${chipClicked.text})`);
        await sleep(350);
      } else {
        emit("mention_warn", `Mention dropdown for "${mentionChip}" did not appear; sending plain text fallback`);
        await browser.cdp.send("Input.insertText", { text: ` ${mentionChip.split(/\s+/).slice(1).join(" ")} ` });
      }
    }

    await browser.cdp.evalJs(buildFocusComposerJs());
    await browser.cdp.send("Input.insertText", { text: `${mentionChip ? " " : ""}${prompt}` });
    await sleep(450);

    const sent = await browser.cdp.evalJs(buildSendJs());
    if (!sent?.sent) {
      return { outcome: "failed", tabUrl: state.url, error: "Could not click Send button on Gemini Web" };
    }
    emit("sent", `Prompt submitted via ${sent.method}`);

    // 3. Watch loop: wait for either external worker_task_report OR Gemini DOM completion
    const deadline = Date.now() + Math.max(30, Number(timeoutSec) || 300) * 1000;
    let seenNew = false;
    let stableCount = 0;
    let prevSig = "";
    let lastTabUrl = state.url;

    while (Date.now() < deadline) {
      if (signal?.aborted) {
        return { outcome: "cancelled", tabUrl: lastTabUrl, error: "Cancelled by user" };
      }
      if (isExternallyCompleted?.()) {
        emit("reported", "Worker reported completion directly via worker_task_report");
        const usageRes = await readUsageFromOpenCdp(browser.cdp, 12_000).catch(() => null);
        return { outcome: "reported", tabUrl: lastTabUrl, usage: usageRes?.ok ? usageRes.usage : null };
      }

      await sleep(1200);
      let st;
      try {
        st = await browser.cdp.evalJs(buildReadStateJs());
      } catch {
        continue;
      }
      if (st?.url) lastTabUrl = st.url;

      if (st?.isAuthWall) {
        return {
          outcome: "needs_auth",
          tabUrl: lastTabUrl,
          error: "Redirected to Google sign-in / verification during execution.",
        };
      }

      if (st.isGenerating || st.bubbles > before.bubbles || st.lastHash !== before.lastHash || st.userTurns > before.userTurns) {
        seenNew = true;
      }

      if (seenNew && !st.isGenerating && st.lastLen > 0) {
        const sig = `${st.bubbles}:${st.lastLen}:${st.lastHash}`;
        if (sig === prevSig) {
          stableCount += 1;
          if (stableCount >= 4) break;
        } else {
          prevSig = sig;
          stableCount = 0;
        }
      } else {
        stableCount = 0;
        prevSig = "";
      }
    }

    if (isExternallyCompleted?.()) {
      const usageRes = await readUsageFromOpenCdp(browser.cdp, 12_000).catch(() => null);
      return { outcome: "reported", tabUrl: lastTabUrl, usage: usageRes?.ok ? usageRes.usage : null };
    }

    // 4. Fallback DOM extraction + quota detection
    const answer = await browser.cdp.evalJs(buildExtractLastBubbleJs());
    const usageRes = await readUsageFromOpenCdp(browser.cdp, 12_000).catch(() => null);
    const usage = usageRes?.ok ? usageRes.usage : null;

    if (answer && answer.length < 400 && LIMIT_RE.test(answer)) {
      return {
        outcome: "quota_limited",
        tabUrl: lastTabUrl,
        usage,
        error: `Gemini Web quota/limit detected: ${answer.slice(0, 220)}`,
      };
    }

    if (Date.now() >= deadline && !answer) {
      return {
        outcome: "timeout",
        tabUrl: lastTabUrl,
        usage,
        error: `Timed out after ${timeoutSec}s waiting for Gemini Web worker response.`,
      };
    }

    return {
      outcome: "dom_done",
      tabUrl: lastTabUrl,
      usage,
      answer: answer || "(Worker finished without text output)",
    };
  } finally {
    await browser.close().catch(() => {});
  }
}

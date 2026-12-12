import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import WebSocket from "ws";

const GEMINI_APP_URL = "https://gemini.google.com/app";

// Battle-tested Gemini Web selectors ported from nomsod-studio/packages/core/vertex_core/chrome_cdp_fixes.py
const SELECTORS = {
  bubble: 'message-content, .model-response-text, .response-container-content, [data-test-id="model-response"]',
  userTurn: 'user-query, .user-query-container, [data-test-id="user-query"]',
  stop: 'button[aria-label*="หยุด"], button[aria-label*="Stop"], button.stop-button, .streaming-indicator',
  composer: 'rich-textarea div[contenteditable="true"], div[contenteditable="true"][role="textbox"], rich-textarea p',
  send: 'button[aria-label*="ส่ง"], button[aria-label*="Send"], .send-button, button.send-button-container, button[data-test-id="send-button"]',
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
    const before = state;

    // 2. Type prompt and send
    const typed = await browser.cdp.evalJs(buildTypePromptJs(prompt));
    if (!typed?.ok) {
      return { outcome: "failed", tabUrl: state.url, error: typed?.error || "Failed to type prompt" };
    }
    await sleep(400);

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
        return { outcome: "reported", tabUrl: lastTabUrl };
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
      return { outcome: "reported", tabUrl: lastTabUrl };
    }

    // 4. Fallback DOM extraction + quota detection
    const answer = await browser.cdp.evalJs(buildExtractLastBubbleJs());
    if (answer && answer.length < 400 && LIMIT_RE.test(answer)) {
      return {
        outcome: "quota_limited",
        tabUrl: lastTabUrl,
        error: `Gemini Web quota/limit detected: ${answer.slice(0, 220)}`,
      };
    }

    if (Date.now() >= deadline && !answer) {
      return {
        outcome: "timeout",
        tabUrl: lastTabUrl,
        error: `Timed out after ${timeoutSec}s waiting for Gemini Web worker response.`,
      };
    }

    return {
      outcome: "dom_done",
      tabUrl: lastTabUrl,
      answer: answer || "(Worker finished without text output)",
    };
  } finally {
    await browser.close().catch(() => {});
  }
}

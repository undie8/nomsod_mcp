import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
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

export function killPidTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 4000,
      });
      return;
    } catch {
      // fall through
    }
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // ignore
  }
}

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

  // 2a. English Month Day + time: "Resets Dec 13, 7:27 PM"
  const enMonthFirst = s.match(/(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})[^0-9]{1,12}(\d{1,2}):(\d{2})\s*(am|pm)?/i);
  if (enMonthFirst) {
    const month = EN_MONTHS[enMonthFirst[1].toLowerCase().slice(0, 3)];
    const day = Number(enMonthFirst[2]);
    let hour = Number(enMonthFirst[3]);
    const min = Number(enMonthFirst[4]);
    const ampm = (enMonthFirst[5] || "").toLowerCase();
    if (ampm === "pm" && hour < 12) hour += 12;
    if (ampm === "am" && hour === 12) hour = 0;
    let d = new Date(now.getFullYear(), month, day, hour, min, 0, 0);
    if (d.getTime() < now.getTime() - 12 * 3600_000) {
      d = new Date(now.getFullYear() + 1, month, day, hour, min, 0, 0);
    }
    return d.toISOString();
  }

  // 2b. English Day Month + time: "Resets 13 Dec at 19:27"
  const enDayFirst = s.match(/(\d{1,2})\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?[^0-9]{1,12}(\d{1,2}):(\d{2})\s*(am|pm)?/i);
  if (enDayFirst) {
    const day = Number(enDayFirst[1]);
    const month = EN_MONTHS[enDayFirst[2].toLowerCase().slice(0, 3)];
    let hour = Number(enDayFirst[3]);
    const min = Number(enDayFirst[4]);
    const ampm = (enDayFirst[5] || "").toLowerCase();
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
    const snap = await cdp.evalJs(`(() => {
      const emailRe = /[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}/i;
      let detectedEmail = null;
      const candidates = document.querySelectorAll('a[aria-label*="@"], button[aria-label*="@"], [data-email]');
      for (const el of candidates) {
        const raw = el.getAttribute("data-email") || el.getAttribute("aria-label") || el.getAttribute("title") || "";
        const m = raw.match(emailRe);
        if (m) {
          detectedEmail = m[0].toLowerCase();
          break;
        }
      }
      return {
        url: location.href,
        isAuthWall: /accounts\\.google\\.com/i.test(location.href) || !!document.querySelector('input[type="email"], input[type="password"]'),
        detectedEmail,
        text: (document.querySelector("main") || document.body)?.innerText || ""
      };
    })()`);
    lastUrl = snap?.url || lastUrl;
    if (snap?.isAuthWall) {
      return { ok: false, needsAuth: true, url: lastUrl, error: "Sign-in required to check usage limits." };
    }
    lastRaw = snap?.text || "";
    if (/(การใช้งานปัจจุบัน|Current usage)/i.test(lastRaw) && /\d{1,3}\s*%/.test(lastRaw)) {
      const parsed = parseGeminiUsageText(lastRaw);
      return { ok: true, url: lastUrl, usage: parsed, detectedEmail: snap?.detectedEmail || null };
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

export async function checkGeminiUsage({
  profileDir,
  headless = true,
  timeoutMs = 25_000,
  provider = "gemini_web",
  startUrl = "",
}) {
  if (provider === "gemini_enterprise") {
    return checkEnterpriseStatus({ profileDir, startUrl, headless, timeoutMs });
  }
  const browser = await launchProfileBrowser({
    profileDir,
    headless,
    url: GEMINI_USAGE_URL,
  });
  try {
    const res = await readUsageFromOpenCdp(browser.cdp, timeoutMs);
    if (res?.ok && res.usage) {
      try {
        await browser.cdp.send("Page.navigate", { url: GEMINI_APP_URL });
        const modelDeadline = Date.now() + 10_000;
        while (Date.now() < modelDeadline) {
          const found = await browser.cdp
            .evalJs(`Boolean(document.querySelector('[data-test-id="bard-mode-menu-button"]'))`)
            .catch(() => false);
          if (found) break;
          await sleep(450);
        }
        await sleep(500);
        const modelInfo = await discoverAndOptionallySelectModel(browser.cdp, null);
        if (modelInfo.availableModels.length > 0) {
          res.usage.availableModels = modelInfo.availableModels;
          res.usage.currentModel = modelInfo.currentModel;
        } else if (modelInfo.currentModel) {
          res.usage.currentModel = modelInfo.currentModel;
        }
      } catch {
        // Model discovery is best-effort during quota check
      }
    }
    return res;
  } finally {
    await browser.close().catch(() => {});
  }
}

const SELECTORS = {
  bubblePrimary: 'message-content',
  bubbleFallback: '.model-response-text, .response-container-content, [data-test-id="model-response"]',
  userTurn: 'user-query, .user-query-container, [data-test-id="user-query"]',
  stop: 'button[aria-label*="หยุด"], button[aria-label*="Stop"], button.stop-button, .streaming-indicator',
  composer: 'rich-textarea div[contenteditable="true"], div[contenteditable="true"][role="textbox"], rich-textarea p',
  send: 'button[aria-label="ส่งข้อความ"], button[aria-label="Send message"], button[aria-label="Send"], button.send-button, button.send-button-container, button[data-test-id="send-button"]',
};

// Strict quota-limit regex (do not falsely cooldown on generic transient errors)
const QUOTA_LIMIT_RE =
  /(reached|exceeded)\s+(your\s+)?(usage\s+|message\s+|daily\s+|weekly\s+)?limit|you['’]ve reached your limit|usage limit|ถึงขีดจำกัด|เกินขีดจำกัด|ครบขีดจำกัดการใช้งาน/i;

const TRANSIENT_ERROR_RE =
  /^(something went wrong|try again later|เกิดข้อผิดพลาด|ลองอีกครั้งในภายหลัง|ไม่สามารถตอบ.{0,20}ได้ในขณะนี้)/i;

export function isHeadlessShellBinary(binPath) {
  return /chrome-headless-shell/i.test(path.basename(String(binPath || "")));
}

function findBinaryRecursive(dir, targetName, maxDepth = 4) {
  if (!dir || maxDepth < 0 || !fs.existsSync(dir)) return null;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const targetLower = targetName.toLowerCase();
  for (const ent of entries) {
    if (ent.isFile() && ent.name.toLowerCase() === targetLower) {
      return path.join(dir, ent.name);
    }
  }
  if (maxDepth === 0) return null;
  // Sort descending so newer version directories (e.g. win64-159...) are checked first
  const subdirs = entries
    .filter((e) => e.isDirectory())
    .sort((a, b) => b.name.localeCompare(a.name));
  for (const sub of subdirs) {
    const found = findBinaryRecursive(path.join(dir, sub.name), targetName, maxDepth - 1);
    if (found) return found;
  }
  return null;
}

export function findChromeBinary({ headless = false } = {}) {
  // For headless worker runs, prefer chrome-headless-shell if installed/configured (lower RAM/CPU, same Blink+V8)
  if (headless && process.env.NOMSOD_HEADLESS_SHELL_DISABLE !== "1") {
    if (process.env.NOMSOD_CHROME_HEADLESS_BIN && fs.existsSync(process.env.NOMSOD_CHROME_HEADLESS_BIN)) {
      return process.env.NOMSOD_CHROME_HEADLESS_BIN;
    }
    const shellBinName = process.platform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell";
    const shellRootDir =
      process.platform === "win32"
        ? path.join(process.env.LOCALAPPDATA || "", "Nomsod MCP", "chrome-headless-shell")
        : process.platform === "darwin"
          ? path.join(os.homedir(), "Library", "Application Support", "Nomsod MCP", "chrome-headless-shell")
          : path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "nomsod-mcp", "chrome-headless-shell");
    const discovered = findBinaryRecursive(shellRootDir, shellBinName, 4);
    if (discovered) return discovered;

    const headlessShellCandidates =
      process.platform === "win32"
        ? [
            "C:\\Program Files\\Google\\Chrome\\Application\\chrome-headless-shell.exe",
          ]
        : process.platform === "darwin"
          ? [
              "/opt/homebrew/bin/chrome-headless-shell",
              "/usr/local/bin/chrome-headless-shell",
            ]
          : [
              "/usr/bin/chrome-headless-shell",
              "/usr/local/bin/chrome-headless-shell",
            ];
    for (const bin of headlessShellCandidates) {
      if (bin && fs.existsSync(bin)) return bin;
    }
  }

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

const LEAN_HEADLESS_FLAGS = [
  "--disable-gpu",
  "--disable-extensions",
  "--disable-sync",
  "--disable-component-update",
  "--disable-default-apps",
  "--disable-domain-reliability",
  "--disable-breakpad",
  "--disable-client-side-phishing-detection",
  "--disable-hang-monitor",
  "--disable-ipc-flooding-protection",
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--metrics-recording-only",
  "--mute-audio",
  "--no-pings",
];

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
    this.eventListeners = new Map();
  }

  on(method, fn) {
    if (!this.eventListeners.has(method)) this.eventListeners.set(method, new Set());
    this.eventListeners.get(method).add(fn);
    return () => this.eventListeners.get(method)?.delete(fn);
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
        } else if (msg.method && this.eventListeners.has(msg.method)) {
          for (const fn of this.eventListeners.get(msg.method)) {
            try {
              fn(msg.params || {});
            } catch {
              // ignore
            }
          }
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

function getDaemonStatePath(profileDir) {
  return path.join(profileDir, ".nomsod-cdp.json");
}

function readDaemonState(profileDir) {
  try {
    const p = getDaemonStatePath(profileDir);
    if (!fs.existsSync(p)) return null;
    const raw = JSON.parse(fs.readFileSync(p, "utf8"));
    if (raw && Number.isInteger(raw.port) && raw.port > 0) return raw;
  } catch {
    // ignore corrupt/stale daemon metadata
  }
  return null;
}

function writeDaemonState(profileDir, data) {
  try {
    fs.writeFileSync(getDaemonStatePath(profileDir), JSON.stringify(data), "utf8");
  } catch {
    // ignore
  }
}

function clearDaemonState(profileDir, expectedPort = null) {
  try {
    const p = getDaemonStatePath(profileDir);
    if (!fs.existsSync(p)) return;
    if (expectedPort !== null) {
      const cur = readDaemonState(profileDir);
      if (cur && cur.port !== expectedPort) return;
    }
    fs.unlinkSync(p);
  } catch {
    // ignore
  }
}

export async function stopSharedHeadlessDaemon(profileDir) {
  const st = readDaemonState(profileDir);
  if (!st) return;
  try {
    if (st.pid) killPidTree(st.pid);
    await sleep(400);
  } catch {
    // ignore
  } finally {
    clearDaemonState(profileDir, st.port);
  }
}

async function openTabOnPort(port, url) {
  const encoded = encodeURIComponent(url);
  for (const method of ["PUT", "GET"]) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/new?${encoded}`, {
        method,
        signal: ctrl.signal,
      });
      if (res.ok) {
        const target = await res.json();
        if (target?.webSocketDebuggerUrl && target?.id) return target;
      }
    } catch {
      // try next method
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

async function closeTabOnPort(port, targetId) {
  if (!port || !targetId) return;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    await fetch(`http://127.0.0.1:${port}/json/close/${encodeURIComponent(targetId)}`, {
      signal: ctrl.signal,
    }).catch(() => {});
  } finally {
    clearTimeout(timer);
  }
}

async function tryAttachNewTab(profileDir, url) {
  const st = readDaemonState(profileDir);
  if (!st || !st.headless) return null;
  try {
    const ver = await fetchJson(`http://127.0.0.1:${st.port}/json/version`, 1500);
    if (!ver?.Browser) throw new Error("CDP version check failed");
  } catch {
    clearDaemonState(profileDir, st.port);
    return null;
  }

  const target = await openTabOnPort(st.port, url);
  if (!target) return null;

  const cdp = new SimpleCdpClient(target.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Page.enable").catch(() => {});
  await cdp.send("DOM.enable").catch(() => {});
  await cdp.send("Runtime.enable").catch(() => {});

  const close = async () => {
    try {
      await closeTabOnPort(st.port, target.id);
    } catch {
      // ignore
    }
    cdp.close();
    try {
      const remaining = await fetchJson(`http://127.0.0.1:${st.port}/json/list`, 1500);
      const pages = Array.isArray(remaining) ? remaining.filter((t) => t.type === "page") : [];
      if (pages.length === 0) {
        clearDaemonState(profileDir, st.port);
      }
    } catch {
      clearDaemonState(profileDir, st.port);
    }
  };

  return {
    pid: st.pid || null,
    port: st.port,
    child: null,
    cdp,
    targetId: target.id,
    sharedDaemon: true,
    browserBin: st.browserBin || null,
    isHeadlessShell: Boolean(st.isHeadlessShell),
    close,
  };
}

export async function launchProfileBrowser({
  profileDir,
  headless = true,
  url = GEMINI_APP_URL,
  detach = false,
  retryOnLock = true,
}) {
  const useHeadlessBin = Boolean(headless && !detach);
  const chromeBin = findChromeBinary({ headless: useHeadlessBin });
  const isHeadlessShell = isHeadlessShellBinary(chromeBin);
  fs.mkdirSync(profileDir, { recursive: true });

  // Visible Takeover Login needs exclusive profile lock -> stop any headless daemon first
  if (detach || !headless) {
    await stopSharedHeadlessDaemon(profileDir);
  } else {
    // Multi-Tab Chrome Pool: attach a new tab to the already-running headless Chrome for this profile
    const attached = await tryAttachNewTab(profileDir, url);
    if (attached) return attached;
  }

  const attemptLaunch = async () => {
    const port = await getFreePort();
    const args = [
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${port}`,
      "--remote-debugging-address=127.0.0.1",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-features=TranslateUI,OptimizationHints,MediaRouter,DialMediaRouteProvider,CalculateNativeWinOcclusion,InterestFeedContentSuggestions",
      "--window-size=1280,900",
    ];
    if (headless) {
      if (!isHeadlessShell) args.push("--headless=new");
      if (process.env.NOMSOD_CHROME_LEAN !== "0") {
        args.push(...LEAN_HEADLESS_FLAGS);
      }
    }
    args.push(url);

    // On Windows, chrome-headless-shell.exe is a console-subsystem binary: detached:true forces CREATE_NEW_CONSOLE (visible black terminal).
    // Setting detached:false + windowsHide:true uses CREATE_NO_WINDOW so no console window ever pops up.
    const spawnDetached = detach || (headless && !(process.platform === "win32" && isHeadlessShell));
    const child = spawn(chromeBin, args, {
      stdio: "ignore",
      detached: spawnDetached,
      windowsHide: headless,
    });
    if (detach) {
      child.unref();
      return { pid: child.pid, port, child, close: async () => {} };
    }
    if (headless) {
      child.unref();
    }

    const deadline = Date.now() + 20_000;
    let pageTarget = null;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        const err = new Error(
          `Chrome exited immediately with code ${child.exitCode}. Profile may already be open in another window.`
        );
        err.exitCode = child.exitCode;
        throw err;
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
      killPidTree(child.pid);
      throw new Error("Timed out waiting for Chrome CDP endpoint to start.");
    }

    if (headless) {
      writeDaemonState(profileDir, {
        pid: child.pid,
        port,
        headless: true,
        browserBin: chromeBin,
        isHeadlessShell,
        startedAt: new Date().toISOString(),
      });
    }

    const cdp = new SimpleCdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send("Page.enable").catch(() => {});
    await cdp.send("DOM.enable").catch(() => {});
    await cdp.send("Runtime.enable").catch(() => {});

    const close = async () => {
      if (headless && pageTarget.id) {
        try {
          await closeTabOnPort(port, pageTarget.id);
        } catch {
          // ignore
        }
        cdp.close();
        try {
          const remaining = await fetchJson(`http://127.0.0.1:${port}/json/list`, 1500);
          const pages = Array.isArray(remaining) ? remaining.filter((t) => t.type === "page") : [];
          if (pages.length > 0) {
            // Other concurrent tabs are still running in this shared headless Chrome!
            return;
          }
        } catch {
          // Browser already exited cleanly after last tab closed
          clearDaemonState(profileDir, port);
          return;
        }
        clearDaemonState(profileDir, port);
      } else {
        try {
          await cdp.send("Browser.close", {}, 3000).catch(() => {});
        } catch {
          // ignore
        }
        cdp.close();
      }
      for (let i = 0; i < 10 && child.exitCode === null; i++) {
        await sleep(150);
      }
      if (child.exitCode === null) {
        killPidTree(child.pid);
        await sleep(250);
      }
    };

    return {
      pid: child.pid,
      port,
      child,
      cdp,
      targetId: pageTarget.id || null,
      sharedDaemon: headless,
      browserBin: chromeBin,
      isHeadlessShell,
      close,
    };
  };

  try {
    return await attemptLaunch();
  } catch (err) {
    // If another tab just booted the shared headless daemon while we were racing, attach to it!
    if (retryOnLock && headless && !detach) {
      await sleep(1200);
      const attached = await tryAttachNewTab(profileDir, url);
      if (attached) return attached;
      if (err?.exitCode === 21) {
        await sleep(800);
        return await attemptLaunch();
      }
    }
    throw err;
  }
}

function buildReadStateJs() {
  return `(() => {
    const url = location.href;
    const title = document.title || "";
    const isAuthWall =
      /accounts\\.google\\.com/i.test(url) ||
      /\\b(sign in|verify it's you|ลงชื่อเข้าใช้)\\b/i.test(title) ||
      !!document.querySelector('input[type="email"], input[type="password"], iframe[src*="recaptcha"]');

    const composer = document.querySelector(${JSON.stringify(SELECTORS.composer)});
    const stopBtn = document.querySelector(${JSON.stringify(SELECTORS.stop)});

    // Prefer non-overlapping primary message-content nodes to avoid double-counting nested selectors
    let bubbles = Array.from(document.querySelectorAll(${JSON.stringify(SELECTORS.bubblePrimary)}));
    if (!bubbles.length) {
      bubbles = Array.from(document.querySelectorAll(${JSON.stringify(SELECTORS.bubbleFallback)}));
    }
    const userTurns = document.querySelectorAll(${JSON.stringify(SELECTORS.userTurn)}).length;
    const lastBubble = bubbles.length ? bubbles[bubbles.length - 1] : null;
    const lastText = lastBubble ? (lastBubble.innerText || lastBubble.textContent || "").trim() : "";

    let h = 5381;
    for (let i = 0; i < lastText.length; i++) {
      h = ((h << 5) + h + lastText.charCodeAt(i)) | 0;
    }

    const isVisible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    let hasPermissionPrompt = false;
    const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
    for (const b of btns) {
      if (!isVisible(b)) continue;
      const t = (b.innerText || b.textContent || "").trim();
      if (/^(อนุญาตเสมอ|always\\s*allow|อนุญาตครั้งเดียว|allow\\s*once)$/i.test(t)) {
        hasPermissionPrompt = true;
        break;
      }
    }

    return {
      url,
      title,
      isAuthWall,
      hasComposer: !!composer,
      isGenerating: !!stopBtn,
      hasPermissionPrompt,
      bubbles: bubbles.length,
      userTurns,
      lastLen: lastText.length,
      lastHash: h,
      lastPreview: lastText.slice(0, 300),
    };
  })()`;
}

function buildAutoApprovePermissionJs() {
  return `(() => {
    const isVisible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const btns = Array.from(document.querySelectorAll('button, [role="button"]')).filter(isVisible);
    const findMatch = (re) => {
      for (let i = btns.length - 1; i >= 0; i--) {
        const b = btns[i];
        if (b.disabled || b.getAttribute("aria-disabled") === "true") continue;
        const txt = (b.innerText || b.textContent || "").trim();
        if (!re.test(txt)) continue;
        // Verify this button belongs to a tool permission card (nearby Deny / Allow once or permission phrasing)
        const card = b.closest('[role="dialog"], mat-card, .confirmation-card, model-response, .response-container') || b.parentElement?.parentElement;
        const cardText = (card?.innerText || card?.textContent || "").trim();
        if (/(ไม่อนุญาต|อนุญาตครั้งเดียว|อนุญาตให้|deny|allow\\s*once|allow\\s+gemini|nomsod\\s*mcp|โปรดตรวจสอบสิทธิ์)/i.test(cardText)) {
          return { el: b, label: txt, context: cardText.replace(/\\s+/g, " ").slice(0, 140) };
        }
      }
      return null;
    };
    const target = findMatch(/^(อนุญาตเสมอ|always\\s*allow)$/i) || findMatch(/^(อนุญาตครั้งเดียว|allow\\s*once)$/i);
    if (!target) return { clicked: false };
    target.el.click();
    return { clicked: true, label: target.label, context: target.context };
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
    let bubbles = Array.from(document.querySelectorAll(${JSON.stringify(SELECTORS.bubblePrimary)}));
    if (!bubbles.length) {
      bubbles = Array.from(document.querySelectorAll(${JSON.stringify(SELECTORS.bubbleFallback)}));
    }
    if (!bubbles.length) return "";
    return (bubbles[bubbles.length - 1].innerText || bubbles[bubbles.length - 1].textContent || "").trim();
  })()`;
}

function buildExtractLastBubbleStructuredJs() {
  return `(async () => {
    const responses = Array.from(document.querySelectorAll('model-response, .response-container, [data-test-id="model-response"]'));
    let root = responses.length ? responses[responses.length - 1] : null;
    if (!root) {
      const bubbles = Array.from(document.querySelectorAll(${JSON.stringify(SELECTORS.bubblePrimary)}));
      root = bubbles.length ? (bubbles[bubbles.length - 1].closest('model-response, .response-container') || bubbles[bubbles.length - 1]) : null;
    }
    if (!root) return { orderedMarkdown: "", images: [], chips: [] };

    const isVisible = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    const SKIP_TAG = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "SVG", "MAT-ICON", "MODEL-THOUGHTS", "MESSAGE-ACTIONS", "FEEDBACK-BUTTONS"]);
    const SKIP_SELECTOR = [
      'model-thoughts',
      '.thoughts-container',
      '[data-test-id="thoughts-container"]',
      'message-actions',
      '.response-footer',
      '.response-actions',
      '.action-buttons',
      '.feedback-buttons',
      '.image-actions',
      '.overlay-buttons',
      '.generated-image-controls',
      'tts-control',
      '.disclaimer',
    ].join(",");

    const CHROME_BTN_RE = /^(แก้ไข|edit|คัดลอก|copy|ดาวน์โหลด|download|แชร์|share|ส่งออก|export|ฟัง|listen|เพิ่มเติม|more|แสดงความคิด|show thinking|คิดเสร็จแล้ว|ถูกใจ|ไม่ถูกใจ|ลองอีกครั้ง|regenerate|ไม่อนุญาต|อนุญาตครั้งเดียว|อนุญาตเสมอ|deny|allow once|always allow|หยุด|stop)$/i;

    const images = [];
    const seenImgSrc = new Set();
    const chips = [];
    const seenChips = new Set();
    const blocks = [];

    const encodeImg = async (img) => {
      const w = img.naturalWidth || img.width || 0;
      const h = img.naturalHeight || img.height || 0;
      const src = img.currentSrc || img.src || "";
      if (!src || src.startsWith("data:image/svg") || w < 180 || h < 180) return null;
      if (seenImgSrc.has(src) || images.length >= 4) return null;
      seenImgSrc.add(src);
      let dataUrl = null;
      let mimeType = "image/png";
      try {
        if (src.startsWith("data:image/")) {
          dataUrl = src;
        } else {
          const res = await fetch(src, { credentials: "include" });
          if (res.ok) {
            const blob = await res.blob();
            mimeType = blob.type || "image/png";
            dataUrl = await new Promise((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result || ""));
              reader.onerror = () => reject(new Error("FileReader failed"));
              reader.readAsDataURL(blob);
            });
          }
        }
      } catch {
        // Fallback: canvas drawImage
      }
      if (!dataUrl) {
        try {
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0);
          dataUrl = canvas.toDataURL("image/png");
          mimeType = "image/png";
        } catch {
          return null;
        }
      }
      const m = String(dataUrl).match(/^data:([^;]+);base64,(.+)$/);
      if (!m) return null;
      const idx = images.length;
      images.push({
        mimeType: m[1] || mimeType,
        dataBase64: m[2],
        alt: (img.getAttribute("alt") || "Generated image").slice(0, 120),
        width: w,
        height: h,
      });
      return idx;
    };

    const isInsideImageContainer = (el) => {
      return Boolean(el.closest('generated-image, single-image, .generated-image, .image-container, .attachment-container'));
    };

    const walk = async (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        const t = String(node.textContent || "").replace(/\\s+/g, " ").trim();
        if (t && !CHROME_BTN_RE.test(t)) {
          blocks.push(t);
        }
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = node.tagName;
      if (SKIP_TAG.has(tag)) return;
      if (node.matches && node.matches(SKIP_SELECTOR)) return;
      if (!isVisible(node)) return;

      if (tag === "IMG") {
        const idx = await encodeImg(node);
        if (idx !== null) {
          blocks.push("[[NOMSOD_IMG:" + idx + "]]");
        }
        return;
      }

      if (tag === "PRE") {
        const code = (node.innerText || node.textContent || "").trim();
        if (code) blocks.push("\\n\`\`\`\\n" + code + "\\n\`\`\`\\n");
        return;
      }

      if (tag === "BUTTON" || node.getAttribute("role") === "button") {
        // Ignore overlay buttons sitting on top of generated images (e.g. "แก้ไข" / "Edit" / Download)
        if (isInsideImageContainer(node)) return;
        const txt = (node.innerText || node.textContent || "").replace(/\\s+/g, " ").trim();
        if (!txt || txt.length < 3 || txt.length > 140 || CHROME_BTN_RE.test(txt)) return;
        if (!seenChips.has(txt)) {
          seenChips.add(txt);
          chips.push(txt);
          blocks.push("[[NOMSOD_CHIP:" + txt.replace(/[\\[\\]\\r\\n]/g, " ").trim() + "]]");
        }
        return;
      }

      if (tag === "UL" || tag === "OL") {
        const items = Array.from(node.children).filter((c) => c.tagName === "LI");
        if (items.length) {
          const lines = items
            .map((li) => (li.innerText || li.textContent || "").replace(/\\s+/g, " ").trim())
            .filter(Boolean)
            .map((t) => "- " + t);
          if (lines.length) blocks.push(lines.join("\\n"));
          return;
        }
      }

      // Leaf-ish text block (<p>, <h1>..<h4>, <blockquote>) with no nested images/buttons
      if (/^(P|H1|H2|H3|H4|BLOCKQUOTE)$/.test(tag) && !node.querySelector('img, button, [role="button"], pre')) {
        const txt = (node.innerText || node.textContent || "").trim();
        if (txt && !CHROME_BTN_RE.test(txt)) {
          blocks.push(txt);
        }
        return;
      }

      for (const child of Array.from(node.childNodes)) {
        await walk(child);
      }
    };

    await walk(root);
    const orderedMarkdown = blocks.filter(Boolean).join("\\n\\n").trim();
    return { orderedMarkdown, images, chips };
  })()`;
}

/**
 * Attach local files/images into Gemini Web composer via CDP:
 * Strategy 1: Direct DOM.setFileInputFiles on existing <input type="file">
 * Strategy 2: Intercept file chooser dialog + click '+' / Upload Files button
 */
async function attachFilesToGemini(cdp, attachments, emit) {
  const validFiles = (attachments || []).filter((p) => typeof p === "string" && fs.existsSync(p));
  if (!validFiles.length) return { ok: true, count: 0 };

  // Strategy 1: Try existing <input type="file">
  try {
    const doc = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
    const q = await cdp.send("DOM.querySelectorAll", {
      nodeId: doc.root.nodeId,
      selector: 'input[type="file"]',
    });
    if (q?.nodeIds?.length) {
      await cdp.send("DOM.setFileInputFiles", {
        nodeId: q.nodeIds[q.nodeIds.length - 1],
        files: validFiles,
      });
      emit("attach", `Attached ${validFiles.length} file(s) via file input`);
      await sleep(1600);
      return { ok: true, count: validFiles.length, method: "direct_input" };
    }
  } catch {
    // fall through to Strategy 2
  }

  // Strategy 2: Intercept file chooser + open upload menu in Gemini Web
  let chooserParams = null;
  const offChooser = cdp.on("Page.fileChooserOpened", (params) => {
    chooserParams = params;
  });

  try {
    await cdp.send("Page.setInterceptFileChooserDialog", { enabled: true });

    // Step 2a: Click '+' / Add files button near composer
    const opened = await cdp.evalJs(`(() => {
      const isVisible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const btns = Array.from(document.querySelectorAll('button, [role="button"]')).filter(isVisible);
      for (const b of btns) {
        const label = ((b.getAttribute("aria-label") || "") + " " + (b.getAttribute("mattooltip") || "") + " " + (b.innerText || "")).toLowerCase();
        if (/upload|เพิ่มไฟล์|อัปโหลด|add files|open upload/i.test(label)) {
          b.click();
          return { clicked: true, label: label.trim().slice(0, 60) };
        }
      }
      return { clicked: false };
    })()`);

    await sleep(500);

    // Step 2b: If a menu opened (not file chooser yet), click "Upload files" / "อัปโหลดไฟล์" menu item
    if (!chooserParams) {
      await cdp.evalJs(`(() => {
        const isVisible = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const items = Array.from(document.querySelectorAll('[role="menuitem"], .cdk-overlay-container button, .mat-mdc-menu-item')).filter(isVisible);
        for (const el of items) {
          const txt = (el.innerText || el.textContent || "").toLowerCase();
          if (/upload files|upload from|อัปโหลดไฟล์|อัปโหลดจาก/i.test(txt)) {
            el.click();
            return { clicked: true, text: txt.trim().slice(0, 60) };
          }
        }
        return { clicked: false };
      })()`);
    }

    const waitDeadline = Date.now() + 4500;
    while (!chooserParams && Date.now() < waitDeadline) {
      await sleep(200);
    }

    if (chooserParams?.backendNodeId) {
      await cdp.send("DOM.setFileInputFiles", {
        backendNodeId: chooserParams.backendNodeId,
        files: validFiles,
      });
      emit("attach", `Attached ${validFiles.length} file(s) via file chooser`);
      await sleep(2000);
      return { ok: true, count: validFiles.length, method: "file_chooser" };
    }

    // Fallback: re-check if <input type="file"> was dynamically injected after clicking menu
    const doc2 = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
    const q2 = await cdp.send("DOM.querySelectorAll", {
      nodeId: doc2.root.nodeId,
      selector: 'input[type="file"]',
    });
    if (q2?.nodeIds?.length) {
      await cdp.send("DOM.setFileInputFiles", {
        nodeId: q2.nodeIds[q2.nodeIds.length - 1],
        files: validFiles,
      });
      emit("attach", `Attached ${validFiles.length} file(s) via dynamic input`);
      await sleep(2000);
      return { ok: true, count: validFiles.length, method: "dynamic_input" };
    }

    emit("attach_warn", `Could not locate Gemini Web upload control (opened=${Boolean(opened?.clicked)})`);
    return { ok: false, count: 0 };
  } finally {
    offChooser();
    await cdp.send("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => {});
  }
}

function buildFindModelMenuButtonJs() {
  return `(() => {
    const isVisible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const direct = document.querySelector('[data-test-id="bard-mode-menu-button"], bard-mode-switcher button, .input-area-switch button, button.input-area-switch');
    if (direct && isVisible(direct)) {
      return { found: true, currentModel: (direct.innerText || direct.textContent || "").replace(/\\s+/g, " ").trim() };
    }
    // Fallback: look for a visible menu button inside the bottom composer bar (e.g. "Neon", "Pro", "Flash", "Thinking", "Fast")
    const composer = document.querySelector(${JSON.stringify(SELECTORS.composer)});
    const bar = composer ? (composer.closest('input-container, .input-area-container, form, .bottom-container') || composer.parentElement?.parentElement?.parentElement) : null;
    if (bar) {
      const btns = Array.from(bar.querySelectorAll('button, [role="button"]')).filter(isVisible);
      for (const b of btns) {
        const txt = (b.innerText || b.textContent || "").replace(/\\s+/g, " ").trim();
        if (txt && txt.length >= 2 && txt.length <= 36 && !/^(ส่ง|send|งาน|tasks|แชท|chat|เครื่องมือ|tools|แนบ|upload)/i.test(txt)) {
          if (b.getAttribute("aria-haspopup") || b.querySelector("mat-icon, svg")) {
            return { found: true, currentModel: txt };
          }
        }
      }
    }
    return { found: false, currentModel: null };
  })()`;
}

async function discoverAndOptionallySelectModel(cdp, desiredModel, emit) {
  try {
    const btnInfo = await cdp.evalJs(`(() => {
      const isVisible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      let btn = document.querySelector('[data-test-id="bard-mode-menu-button"], bard-mode-switcher button, .input-area-switch button, button.input-area-switch');
      if (!btn || !isVisible(btn)) {
        const composer = document.querySelector(${JSON.stringify(SELECTORS.composer)});
        const bar = composer ? (composer.closest('input-container, .input-area-container, form, .bottom-container') || composer.parentElement?.parentElement?.parentElement) : null;
        if (bar) {
          btn = Array.from(bar.querySelectorAll('button, [role="button"]')).find((b) => {
            if (!isVisible(b)) return false;
            const txt = (b.innerText || b.textContent || "").replace(/\\s+/g, " ").trim();
            return txt && txt.length >= 2 && txt.length <= 36 && !/^(ส่ง|send|งาน|tasks|แชท|chat|เครื่องมือ|tools|แนบ|upload)/i.test(txt) && (b.getAttribute("aria-haspopup") || b.querySelector("mat-icon, svg"));
          });
        }
      }
      if (!btn || !isVisible(btn)) return { found: false, currentModel: null };
      const r = btn.getBoundingClientRect();
      return {
        found: true,
        currentModel: (btn.innerText || btn.textContent || "").replace(/\\s+/g, " ").trim() || null,
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
      };
    })()`);
    if (!btnInfo?.found) return { currentModel: null, availableModels: [] };

    // Use a real trusted CDP mouse click so Angular/Material gem-menu opens reliably
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: btnInfo.x, y: btnInfo.y, button: "left", clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: btnInfo.x, y: btnInfo.y, button: "left", clickCount: 1 });
    await sleep(650);

    const menuRes = await cdp.evalJs(`(() => {
      const isVisible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const items = Array.from(document.querySelectorAll(
        'gem-menu-item[role="menuitemradio"], [data-test-id^="bard-mode-option-"], .cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="menuitemradio"], .cdk-overlay-container [role="option"], .cdk-overlay-container button.bard-mode-list-button'
      )).filter(isVisible);
      const seen = new Set();
      const models = [];
      let selectedTarget = null;
      const desired = ${JSON.stringify(String(desiredModel || "").trim().toLowerCase())};
      for (const el of items) {
        const testId = String(el.getAttribute("data-test-id") || "");
        if (/upsell/i.test(testId) || el.getAttribute("aria-disabled") === "true") continue;
        const lines = (el.innerText || el.textContent || "").split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
        if (!lines.length) continue;
        let label = lines[0].slice(0, 60);
        let description = lines.slice(1).join(" · ").slice(0, 120);
        // Gemini Web (TH/EN) often puts short model name on line 2 (e.g. "ความช่วยเหลือในเรื่องทั่วๆ ไป\\n4 Hydrogen")
        if (lines.length >= 2 && lines[1].length <= 28 && lines[0].length > lines[1].length) {
          label = lines[1].slice(0, 60);
          description = lines[0].slice(0, 120);
        }
        if (!label || seen.has(label.toLowerCase())) continue;
        seen.add(label.toLowerCase());
        models.push({ label, description });
        const fullLower = lines.join(" ").toLowerCase();
        if (desired && !selectedTarget && (label.toLowerCase() === desired || label.toLowerCase().includes(desired) || fullLower.includes(desired))) {
          const r = el.getBoundingClientRect();
          selectedTarget = {
            label,
            x: Math.round(r.left + r.width / 2),
            y: Math.round(r.top + r.height / 2),
          };
        }
      }
      return { models, selectedTarget };
    })()`);

    let selectedLabel = null;
    if (menuRes?.selectedTarget) {
      const t = menuRes.selectedTarget;
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: t.x, y: t.y, button: "left", clickCount: 1 });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: t.x, y: t.y, button: "left", clickCount: 1 });
      selectedLabel = t.label;
      emit?.("model", `Selected model "${selectedLabel}"`);
      await sleep(350);
    } else {
      // Close menu cleanly with Escape
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }).catch(() => {});
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }).catch(() => {});
      await sleep(200);
    }

    return {
      currentModel: selectedLabel || btnInfo.currentModel || null,
      availableModels: Array.isArray(menuRes?.models) ? menuRes.models : [],
    };
  } catch {
    return { currentModel: null, availableModels: [] };
  }
}

export async function runGeminiWebWorker({
  profileDir,
  prompt,
  provider = "gemini_web",
  startUrl: configuredStartUrl = "",
  resumeTabUrl = null,
  attachments = [],
  headless = true,
  timeoutSec = 300,
  mentionChip = "Nomsod Mcp",
  tasksMode = true,
  selectedModel = null,
  autoApprovePermissions = process.env.NOMSOD_AUTO_APPROVE_MCP !== "0",
  signal,
  isExternallyCompleted,
  onBrowserLaunched,
  onEvent,
}) {
  if (provider === "gemini_enterprise") {
    return runGeminiEnterpriseWorker({
      profileDir,
      startUrl: configuredStartUrl,
      prompt,
      resumeTabUrl,
      attachments,
      headless,
      timeoutSec,
      selectedModel,
      signal,
      onBrowserLaunched,
      onEvent,
    });
  }
  const isResuming =
    typeof resumeTabUrl === "string" &&
    /^https:\/\/gemini\.google\.com\/app\/[a-z0-9_-]+/i.test(resumeTabUrl.trim());
  const startUrl = isResuming ? resumeTabUrl.trim() : GEMINI_APP_URL;

  const browser = await launchProfileBrowser({
    profileDir,
    headless,
    url: startUrl,
  });

  try {
    onBrowserLaunched?.(browser.pid);
  } catch {
    // ignore
  }

  const emit = (type, msg) => {
    try {
      onEvent?.(type, msg);
    } catch {
      // ignore
    }
  };

  try {
    // 1. Wait for Gemini Web composer or auth wall (up to 45s on resumed long chats, 35s on fresh)
    const readyWaitMs = isResuming ? 45_000 : 35_000;
    const readyDeadline = Date.now() + readyWaitMs;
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
        outcome: isResuming ? "failed" : "needs_auth",
        tabUrl: state?.url || GEMINI_APP_URL,
        error: `Gemini Web composer did not load within ${readyWaitMs / 1000}s (url=${state?.url || "unknown"}).`,
      };
    }

    emit(
      "ready",
      `Gemini Web loaded (${state.url})${isResuming ? " [resumed thread]" : ""} [${browser.isHeadlessShell ? "chrome-headless-shell" : "chrome"}]`
    );

    // 1.5 Switch to Tasks ("งาน") mode on fresh chats (existing threads retain their mode)
    if (tasksMode && !isResuming) {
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

    // 1.6 Discover this account's live available models & select requested model if specified
    const modelInfo = await discoverAndOptionallySelectModel(browser.cdp, selectedModel, emit);

    // 1.8 Upload file/image attachments if provided
    if (Array.isArray(attachments) && attachments.length > 0) {
      await attachFilesToGemini(browser.cdp, attachments, emit);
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

    // 3. Watch loop: wait for external worker_task_report OR genuine NEW assistant bubble completion
    const deadline = Date.now() + Math.max(30, Number(timeoutSec) || 300) * 1000;
    let seenGenerating = false;
    let seenAssistantProgress = false;
    let stableCount = 0;
    let prevSig = "";
    let lastTabUrl = state.url;
    const autoApprovedPermissions = [];

    while (Date.now() < deadline) {
      if (signal?.aborted) {
        return {
          outcome: "cancelled",
          tabUrl: lastTabUrl,
          browserBin: browser.browserBin || null,
          isHeadlessShell: Boolean(browser.isHeadlessShell),
          autoApprovedPermissions,
          error: "Cancelled by user",
        };
      }
      if (isExternallyCompleted?.()) {
        emit("reported", "Worker reported completion directly via worker_task_report");
        // Wait for Gemini Web to finish rendering its final response & any generated/show_file <img> in the DOM
        const settleDeadline = Date.now() + 18_000;
        let idleTicks = 0;
        while (Date.now() < settleDeadline) {
          const cur = await browser.cdp.evalJs(buildReadStateJs()).catch(() => null);
          if (cur?.url) lastTabUrl = cur.url;
          if (cur && !cur.isGenerating) {
            idleTicks += 1;
            if (idleTicks >= 2) break;
          } else {
            idleTicks = 0;
          }
          await sleep(900);
        }
        const structured = await browser.cdp.evalJs(buildExtractLastBubbleStructuredJs(), 20_000).catch(() => null);
        const usageRes = await readUsageFromOpenCdp(browser.cdp, 12_000).catch(() => null);
        const usage = usageRes?.ok ? usageRes.usage : null;
        if (usage && modelInfo.availableModels.length) {
          usage.availableModels = modelInfo.availableModels;
          usage.currentModel = modelInfo.currentModel;
        }
        return {
          outcome: "reported",
          tabUrl: lastTabUrl,
          browserBin: browser.browserBin || null,
          isHeadlessShell: Boolean(browser.isHeadlessShell),
          autoApprovedPermissions,
          availableModels: modelInfo.availableModels,
          currentModel: modelInfo.currentModel,
          images: Array.isArray(structured?.images) ? structured.images : [],
          chips: Array.isArray(structured?.chips) ? structured.chips : [],
          usage,
        };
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
          browserBin: browser.browserBin || null,
          isHeadlessShell: Boolean(browser.isHeadlessShell),
          autoApprovedPermissions,
          error: "Redirected to Google sign-in / verification during execution.",
        };
      }

      // Auto-click MCP permission prompts ("อนุญาตเสมอ" / "Always allow") so workers never stall on confirmation cards
      if (autoApprovePermissions && st.hasPermissionPrompt) {
        try {
          const approved = await browser.cdp.evalJs(buildAutoApprovePermissionJs());
          if (approved?.clicked) {
            autoApprovedPermissions.push({
              at: new Date().toISOString(),
              label: approved.label,
              context: approved.context || "",
            });
            emit(
              "permission_approved",
              `Auto-clicked "${approved.label}"${approved.context ? ` (${approved.context.slice(0, 90)})` : ""}`
            );
            seenGenerating = true;
            stableCount = 0;
            prevSig = "";
            await sleep(900);
            continue;
          }
        } catch {
          // ignore transient click error and retry next tick
        }
      }

      if (st.isGenerating) {
        seenGenerating = true;
      }

      // Never finalize while an unclicked permission prompt is still visible on screen
      if (st.hasPermissionPrompt) {
        stableCount = 0;
        prevSig = "";
        continue;
      }

      // Only count assistant progress when a NEW assistant bubble appears OR the last bubble's content genuinely changes!
      // (Never treat userTurns increase alone on a resumed thread as assistant completion.)
      const hasNewAssistantContent =
        st.bubbles > before.bubbles ||
        (st.lastLen > 0 && st.lastHash !== before.lastHash);

      if (hasNewAssistantContent) {
        seenAssistantProgress = true;
      }

      if (seenAssistantProgress && !st.isGenerating && st.lastLen > 0) {
        const sig = `${st.bubbles}:${st.lastLen}:${st.lastHash}`;
        if (sig === prevSig) {
          stableCount += 1;
          if (stableCount >= 4) break;
        } else {
          prevSig = sig;
          stableCount = 0;
        }
      } else if (seenGenerating && !st.isGenerating && hasNewAssistantContent) {
        stableCount = 1;
        prevSig = `${st.bubbles}:${st.lastLen}:${st.lastHash}`;
      } else {
        stableCount = 0;
        prevSig = "";
      }
    }

    if (isExternallyCompleted?.()) {
      const settleDeadline = Date.now() + 18_000;
      let idleTicks = 0;
      while (Date.now() < settleDeadline) {
        const cur = await browser.cdp.evalJs(buildReadStateJs()).catch(() => null);
        if (cur?.url) lastTabUrl = cur.url;
        if (cur && !cur.isGenerating) {
          idleTicks += 1;
          if (idleTicks >= 2) break;
        } else {
          idleTicks = 0;
        }
        await sleep(900);
      }
      const structured = await browser.cdp.evalJs(buildExtractLastBubbleStructuredJs(), 20_000).catch(() => null);
      const usageRes = await readUsageFromOpenCdp(browser.cdp, 12_000).catch(() => null);
      const usage = usageRes?.ok ? usageRes.usage : null;
      if (usage && modelInfo.availableModels.length) {
        usage.availableModels = modelInfo.availableModels;
        usage.currentModel = modelInfo.currentModel;
      }
      return {
        outcome: "reported",
        tabUrl: lastTabUrl,
        browserBin: browser.browserBin || null,
        isHeadlessShell: Boolean(browser.isHeadlessShell),
        autoApprovedPermissions,
        availableModels: modelInfo.availableModels,
        currentModel: modelInfo.currentModel,
        images: Array.isArray(structured?.images) ? structured.images : [],
        chips: Array.isArray(structured?.chips) ? structured.chips : [],
        usage,
      };
    }

    // 4. Fallback DOM extraction (ordered text + inline generated images + clickable chips) + quota detection
    const structured = seenAssistantProgress
      ? await browser.cdp.evalJs(buildExtractLastBubbleStructuredJs(), 20_000).catch(() => null)
      : null;
    const rawFallbackText = seenAssistantProgress ? await browser.cdp.evalJs(buildExtractLastBubbleJs()).catch(() => "") : "";
    const answer = structured?.orderedMarkdown || rawFallbackText || "";
    const images = Array.isArray(structured?.images) ? structured.images : [];
    const chips = Array.isArray(structured?.chips) ? structured.chips : [];
    const usageRes = await readUsageFromOpenCdp(browser.cdp, 12_000).catch(() => null);
    const usage = usageRes?.ok ? usageRes.usage : null;
    if (usage && modelInfo.availableModels.length) {
      usage.availableModels = modelInfo.availableModels;
      usage.currentModel = modelInfo.currentModel;
    }
    const diagMeta = {
      browserBin: browser.browserBin || null,
      isHeadlessShell: Boolean(browser.isHeadlessShell),
      autoApprovedPermissions,
      availableModels: modelInfo.availableModels,
      currentModel: modelInfo.currentModel,
      images,
      chips,
    };

    if (answer && answer.length < 500 && QUOTA_LIMIT_RE.test(answer)) {
      return {
        outcome: "quota_limited",
        tabUrl: lastTabUrl,
        usage,
        ...diagMeta,
        error: `Gemini Web quota/limit detected: ${answer.slice(0, 220)}`,
      };
    }

    if (
      !seenAssistantProgress &&
      usage &&
      ((typeof usage.currentUsedPct === "number" && usage.currentUsedPct >= 100) ||
        (typeof usage.weeklyUsedPct === "number" && usage.weeklyUsedPct >= 100))
    ) {
      return {
        outcome: "quota_limited",
        tabUrl: lastTabUrl,
        usage,
        ...diagMeta,
        error: `Gemini Web usage reached 100% (current=${usage.currentUsedPct}%, weekly=${usage.weeklyUsedPct}%).`,
      };
    }

    if (answer && answer.length < 300 && TRANSIENT_ERROR_RE.test(answer)) {
      return {
        outcome: "failed",
        tabUrl: lastTabUrl,
        usage,
        ...diagMeta,
        error: `Gemini Web transient error: ${answer.slice(0, 220)}`,
      };
    }

    if (Date.now() >= deadline && !seenAssistantProgress) {
      return {
        outcome: "timeout",
        tabUrl: lastTabUrl,
        usage,
        ...diagMeta,
        error: `Timed out after ${timeoutSec}s waiting for a new Gemini Web response.`,
      };
    }

    return {
      outcome: "dom_done",
      tabUrl: lastTabUrl,
      usage,
      ...diagMeta,
      answer: answer || (diagMeta.images.length ? "" : "(Worker finished without text output)"),
    };
  } finally {
    await browser.close().catch(() => {});
  }
}

// ── Gemini Enterprise (vertexaisearch.cloud.google) Shadow-DOM Adapter ───────

const DEFAULT_ENTERPRISE_URL = "https://vertexaisearch.cloud.google/";

function isEnterpriseUrl(url) {
  return typeof url === "string" && /^https:\/\/vertexaisearch\.cloud\.google\//i.test(url.trim());
}

function buildEnterpriseStateJs() {
  return `(() => {
    const href = location.href || "";
    const isAuthWall =
      /^https:\\/\\/(accounts|auth\\.cloud)\\.google\\.com?/i.test(href) ||
      /\\/signin|\\/select-session|\\/ServiceLogin/i.test(href);
    function deepAll(root, pred, out = []) {
      if (!root || !root.querySelectorAll) return out;
      for (const el of root.querySelectorAll("*")) {
        if (pred(el)) out.push(el);
        if (el.shadowRoot) deepAll(el.shadowRoot, pred, out);
      }
      return out;
    }
    function deepText(node) {
      if (!node) return "";
      if (node.nodeType === 3) return node.textContent || "";
      if (node.nodeType !== 1) return "";
      const tag = node.tagName.toLowerCase();
      if (tag === "style" || tag === "script") return "";
      let out = "";
      if (node.shadowRoot) {
        for (const ch of node.shadowRoot.childNodes) out += deepText(ch);
      }
      for (const ch of node.childNodes) out += deepText(ch);
      return out;
    }
    const boxes = deepAll(document, (el) =>
      (el.getAttribute && el.getAttribute("role") === "textbox" && el.classList && el.classList.contains("ProseMirror")) ||
      (el.getAttribute && el.getAttribute("role") === "textbox" && el.isContentEditable) ||
      el.tagName === "TEXTAREA"
    );
    const stopBtns = deepAll(document, (el) => {
      const tag = el.tagName.toLowerCase();
      if (tag !== "button" && tag !== "md-icon-button" && el.getAttribute("role") !== "button") return false;
      const aria = (el.getAttribute("aria-label") || "").trim();
      const txt = (el.innerText || "").trim().toLowerCase();
      return /^(หยุด|stop|cancel)$/i.test(aria) || txt === "stop";
    });
    const responses = deepAll(document, (el) => el.tagName.toLowerCase() === "ucs-response-markdown");
    const lastEl = responses.length > 0 ? responses[responses.length - 1] : null;
    const t = lastEl ? deepText(lastEl).trim() : "";
    let h = 5381;
    for (let i = 0; i < t.length; i++) {
      h = ((h << 5) + h + t.charCodeAt(i)) | 0;
    }
    return {
      isAuthWall,
      hasComposer: boxes.length > 0,
      isGen: stopBtns.length > 0,
      count: responses.length,
      lastLen: t.length,
      lastHash: h,
      url: href,
    };
  })()`;
}

function buildEnterpriseExtractJs() {
  return `(() => {
    function deepAll(root, pred, out = []) {
      if (!root || !root.querySelectorAll) return out;
      for (const el of root.querySelectorAll("*")) {
        if (pred(el)) out.push(el);
        if (el.shadowRoot) deepAll(el.shadowRoot, pred, out);
      }
      return out;
    }
    function toMd(node) {
      if (!node) return "";
      if (node.nodeType === 3) return node.textContent || "";
      if (node.nodeType !== 1) return "";
      const tag = node.tagName.toLowerCase();
      if (tag === "style" || tag === "script" || tag === "button" || tag === "md-icon" || tag === "md-icon-button") return "";
      if (tag === "br") return "\\n";
      if (tag === "pre") {
        const code = node.querySelector("code");
        const cls = (code && code.className) || "";
        const lang = (cls.match(/language-([\\w+-]+)/) || [])[1] || "";
        const body = (code ? code.textContent : node.textContent || "").replace(/\\n$/, "");
        return "\\n\`\`\`" + lang + "\\n" + body + "\\n\`\`\`\\n\\n";
      }
      if (tag === "code") return "\`" + (node.textContent || "") + "\`";
      let inner = "";
      if (node.shadowRoot) {
        for (const ch of node.shadowRoot.childNodes) inner += toMd(ch);
      }
      for (const ch of node.childNodes) inner += toMd(ch);
      if (/^h[1-6]$/.test(tag)) return "\\n" + "#".repeat(Number(tag[1])) + " " + inner.trim() + "\\n\\n";
      if (tag === "li") return "- " + inner.trim() + "\\n";
      if (tag === "p" || tag === "div" || tag === "ul" || tag === "ol" || tag === "blockquote") {
        const s = inner.trim();
        return s ? s + "\\n\\n" : "";
      }
      if (tag === "strong" || tag === "b") return "**" + inner + "**";
      if (tag === "em" || tag === "i") return "*" + inner + "*";
      if (tag === "a") {
        const href = node.getAttribute("href") || "";
        return href ? "[" + inner.trim() + "](" + href + ")" : inner;
      }
      return inner;
    }
    const responses = deepAll(document, (el) => el.tagName.toLowerCase() === "ucs-response-markdown");
    const lastEl = responses.length > 0 ? responses[responses.length - 1] : null;
    const text = lastEl ? toMd(lastEl).replace(/\\n{3,}/g, "\\n\\n").trim() : "";
    return { text, count: responses.length, url: location.href };
  })()`;
}

async function discoverAndSelectEnterpriseModel(cdp, selectedModel, emit) {
  const result = { currentModel: null, availableModels: [] };
  try {
    const findTriggerJs = `(() => {
      const cleanText = (s) => (s || "")
        .replace(/\\b(keyboard_arrow_down|keyboard_arrow_up|expand_more|expand_less|arrow_drop_down|chevron_down|check|done)\\b/gi, "")
        .replace(/\\s+/g, " ").trim();
      function deepAll(root, pred, out = []) {
        if (!root || !root.querySelectorAll) return out;
        for (const el of root.querySelectorAll("*")) {
          if (pred(el)) out.push(el);
          if (el.shadowRoot) deepAll(el.shadowRoot, pred, out);
        }
        return out;
      }
      const btns = deepAll(document, (el) => {
        const tag = (el.tagName || "").toUpperCase();
        const role = (el.getAttribute && el.getAttribute("role")) || "";
        const isBtn = tag === "BUTTON" || role === "button" || role === "combobox"
          || tag.includes("BUTTON") || tag.includes("MODEL") || Boolean(el.getAttribute && el.getAttribute("aria-haspopup"));
        if (!isBtn) return false;
        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
        if (!r || r.width < 20 || r.height < 16 || r.width > 340 || r.height > 80) return false;
        const txt = cleanText(el.innerText || el.textContent || "");
        const aria = cleanText((el.getAttribute && el.getAttribute("aria-label")) || "");
        if (!txt && !aria) return false;
        if (txt.length > 60) return false;
        const combined = (txt + " " + aria).toLowerCase();
        return /^(auto|อัตโนมัติ|gemini|4\\s|3\\.)/i.test(txt)
          || /(^|\\s)(auto|carbon|hydrogen|argon|neon|3\\.1 pro|2\\.5|3\\.5|flash|pro)(\\s|$)/i.test(combined)
          || /(model|โมเดล|เลือกโมเดล)/i.test(aria);
      });
      btns.sort((a, b) => {
        const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
        if (Math.abs(rb.top - ra.top) > 30) return rb.top - ra.top;
        return (ra.width * ra.height) - (rb.width * rb.height);
      });
      const trigger = btns[0];
      if (!trigger) return { ok: false };
      const curText = cleanText(trigger.innerText || trigger.textContent || "");
      const innerBtn = (trigger.shadowRoot && trigger.shadowRoot.querySelector('button, [role="button"], a')) || trigger;
      try { innerBtn.focus && innerBtn.focus(); } catch {}
      innerBtn.click();
      return { ok: true, current: curText };
    })()`;

    const opened = await cdp.evalJs(findTriggerJs, 8_000).catch(() => null);
    if (!opened?.ok) return result;
    result.currentModel = opened.current || null;
    await sleep(550);

    const targetNorm = String(selectedModel || "").trim().toLowerCase();
    const readAndPickJs = `(() => {
      const target = ${JSON.stringify(targetNorm)};
      const cleanText = (s) => (s || "")
        .replace(/\\b(keyboard_arrow_down|keyboard_arrow_up|expand_more|expand_less|arrow_drop_down|chevron_down|check|done|spark|auto_awesome)\\b/gi, "")
        .replace(/\\s+/g, " ").trim();
      function deepAll(root, pred, out = []) {
        if (!root || !root.querySelectorAll) return out;
        for (const el of root.querySelectorAll("*")) {
          if (pred(el)) out.push(el);
          if (el.shadowRoot) deepAll(el.shadowRoot, pred, out);
        }
        return out;
      }
      const items = deepAll(document, (el) => {
        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
        if (!r || r.width < 30 || r.height < 18 || r.width > 560 || r.height > 160) return false;
        const role = (el.getAttribute && el.getAttribute("role")) || "";
        const tag = (el.tagName || "").toUpperCase();
        return role === "menuitem" || role === "menuitemradio" || role === "option" || tag === "MD-MENU-ITEM" || tag === "MAT-OPTION";
      });
      const seen = new Set();
      const models = [];
      let pickedEl = null;
      let pickedLabel = null;
      for (const el of items) {
        const raw = (el.innerText || el.textContent || "").trim();
        const lines = raw.split(/\\n+/).map((x) => cleanText(x)).filter(Boolean);
        const label = (lines[0] || "").slice(0, 60);
        const description = (lines.slice(1).join(" ") || "").slice(0, 120);
        if (!label || seen.has(label.toLowerCase())) continue;
        seen.add(label.toLowerCase());
        models.push({ label, description });
        if (target && !pickedEl) {
          const low = label.toLowerCase();
          if (low === target || low.includes(target) || target.includes(low)) {
            pickedEl = el;
            pickedLabel = label;
          }
        }
      }
      if (pickedEl) {
        const innerOpt = (pickedEl.shadowRoot && pickedEl.shadowRoot.querySelector('li, button, [role="menuitem"], [tabindex]')) || pickedEl;
        try { innerOpt.focus && innerOpt.focus(); } catch {}
        innerOpt.click();
        return { models, picked: pickedLabel };
      }
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }));
      return { models, picked: null };
    })()`;

    const menuRes = await cdp.evalJs(readAndPickJs, 8_000).catch(() => null);
    if (Array.isArray(menuRes?.models) && menuRes.models.length > 0) {
      result.availableModels = menuRes.models;
    }
    if (menuRes?.picked) {
      result.currentModel = menuRes.picked;
      emit?.("model", `Selected Enterprise model "${menuRes.picked}"`);
      await sleep(350);
    }
  } catch {
    // best-effort
  }
  return result;
}

async function attachFilesToEnterprise(cdp, attachments, emit) {
  const validFiles = (attachments || []).filter((p) => typeof p === "string" && fs.existsSync(p));
  if (!validFiles.length) return;
  try {
    await cdp.send("DOM.getDocument", { depth: 0 }, 10_000);
    const findJs = `(() => {
      function findFile(root) {
        for (const el of root.querySelectorAll("*")) {
          if (el.tagName === "INPUT" && el.type === "file") return el;
          if (el.shadowRoot) {
            const hit = findFile(el.shadowRoot);
            if (hit) return hit;
          }
        }
        return null;
      }
      return findFile(document);
    })()`;
    const evalRes = await cdp.send("Runtime.evaluate", { expression: findJs, returnByValue: false }, 10_000);
    const objId = evalRes?.result?.objectId;
    if (!objId) {
      emit?.("attach_warn", "input[type=file] not found in Enterprise Shadow DOM");
      return;
    }
    const reqNode = await cdp.send("DOM.requestNode", { objectId: objId }, 10_000);
    const nodeId = reqNode?.nodeId;
    if (!nodeId) return;
    await cdp.send("DOM.setFileInputFiles", { files: validFiles, nodeId }, 15_000);
    emit?.("attach", `Attached ${validFiles.length} file(s) to Gemini Enterprise`);
    await sleep(2000);
  } catch (err) {
    emit?.("attach_warn", `Enterprise file upload failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function checkEnterpriseStatus({ profileDir, startUrl = "", headless = true, timeoutMs = 25_000 }) {
  const targetUrl = isEnterpriseUrl(startUrl) ? startUrl.trim() : DEFAULT_ENTERPRISE_URL;
  const browser = await launchProfileBrowser({
    profileDir,
    headless,
    url: targetUrl,
  });
  try {
    const deadline = Date.now() + timeoutMs;
    let state = null;
    while (Date.now() < deadline) {
      state = await browser.cdp.evalJs(buildEnterpriseStateJs(), 8_000).catch(() => null);
      if (state?.isAuthWall) {
        return {
          ok: false,
          needsAuth: true,
          error: `Sign-in required on Gemini Enterprise (${state.url}). Run Takeover Login first.`,
        };
      }
      if (state?.hasComposer) break;
      await sleep(700);
    }
    if (!state?.hasComposer) {
      return {
        ok: false,
        needsAuth: true,
        error: `Gemini Enterprise composer did not load (${state?.url || targetUrl}).`,
      };
    }
    await sleep(500);
    const modelInfo = await discoverAndSelectEnterpriseModel(browser.cdp, null, null);
    return {
      ok: true,
      needsAuth: false,
      detectedEmail: null,
      usage: {
        plan: "ENTERPRISE",
        currentUsedPct: null,
        weeklyUsedPct: null,
        availableModels: modelInfo.availableModels,
        currentModel: modelInfo.currentModel,
        checkedAt: new Date().toISOString(),
      },
    };
  } finally {
    await browser.close().catch(() => {});
  }
}

async function runGeminiEnterpriseWorker({
  profileDir,
  startUrl: configuredStartUrl = "",
  prompt,
  resumeTabUrl = null,
  attachments = [],
  headless = true,
  timeoutSec = 300,
  selectedModel = null,
  signal,
  onBrowserLaunched,
  onEvent,
}) {
  const startUrl = isEnterpriseUrl(resumeTabUrl)
    ? resumeTabUrl.trim()
    : isEnterpriseUrl(configuredStartUrl)
      ? configuredStartUrl.trim()
      : DEFAULT_ENTERPRISE_URL;

  const browser = await launchProfileBrowser({
    profileDir,
    headless,
    url: startUrl,
  });

  try {
    onBrowserLaunched?.(browser.pid);
  } catch {
    // ignore
  }

  const emit = (type, msg) => {
    try {
      onEvent?.(type, msg);
    } catch {
      // ignore
    }
  };

  try {
    const readyDeadline = Date.now() + 45_000;
    let state = null;
    while (Date.now() < readyDeadline) {
      if (signal?.aborted) throw new Error("Task cancelled");
      state = await browser.cdp.evalJs(buildEnterpriseStateJs(), 8_000).catch(() => null);
      if (state?.isAuthWall) {
        return {
          outcome: "needs_auth",
          tabUrl: state.url,
          browserBin: browser.browserBin || null,
          isHeadlessShell: Boolean(browser.isHeadlessShell),
          error: `Gemini Enterprise sign-in required (${state.url}). Run Takeover Login to sign in.`,
        };
      }
      if (state?.hasComposer) break;
      await sleep(700);
    }

    if (!state?.hasComposer) {
      return {
        outcome: "needs_auth",
        tabUrl: state?.url || startUrl,
        browserBin: browser.browserBin || null,
        isHeadlessShell: Boolean(browser.isHeadlessShell),
        error: `Gemini Enterprise composer did not load within 45s (url=${state?.url || startUrl}).`,
      };
    }

    emit(
      "ready",
      `Gemini Enterprise loaded (${state.url}) [${browser.isHeadlessShell ? "chrome-headless-shell" : "chrome"}]`
    );

    const modelInfo = await discoverAndSelectEnterpriseModel(browser.cdp, selectedModel, emit);

    if (Array.isArray(attachments) && attachments.length > 0) {
      await attachFilesToEnterprise(browser.cdp, attachments, emit);
    }

    const before = (await browser.cdp.evalJs(buildEnterpriseStateJs(), 8_000).catch(() => null)) || {
      isGen: false,
      count: 0,
      lastLen: 0,
      lastHash: 5381,
    };

    const typeJs = `(() => {
      const promptText = ${JSON.stringify(String(prompt || ""))};
      function deepFind(root, pred) {
        for (const el of root.querySelectorAll("*")) {
          if (pred(el)) return el;
          if (el.shadowRoot) {
            const hit = deepFind(el.shadowRoot, pred);
            if (hit) return hit;
          }
        }
        return null;
      }
      const box = deepFind(document, (el) =>
        (el.getAttribute && el.getAttribute("role") === "textbox" && el.classList && el.classList.contains("ProseMirror")) ||
        (el.getAttribute && el.getAttribute("role") === "textbox" && el.isContentEditable)
      ) || deepFind(document, (el) => el.tagName === "TEXTAREA");
      if (!box) return { ok: false, error: "NO_BOX" };
      box.focus();
      let method = "UNKNOWN";
      if (box.tagName === "TEXTAREA") {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
        if (setter) setter.call(box, promptText);
        else box.value = promptText;
        box.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
        box.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
        method = "TEXTAREA_VALUE";
      } else {
        try {
          const sel = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(box);
          sel.removeAllRanges();
          sel.addRange(range);
          range.deleteContents();
        } catch {}
        let okPaste = false;
        try {
          const dt = new DataTransfer();
          dt.setData("text/plain", promptText);
          const ev = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true, composed: true });
          box.dispatchEvent(ev);
          okPaste = (box.innerText || "").trim().length > 0;
          if (okPaste) method = "CLIPBOARD_PASTE";
        } catch {}
        if (!okPaste) {
          try {
            document.execCommand("selectAll", false, null);
            if (document.execCommand("insertText", false, promptText) && (box.innerText || "").trim().length > 0) {
              okPaste = true;
              method = "EXEC_INSERT_TEXT";
            }
          } catch {}
        }
        if (!okPaste) {
          box.textContent = promptText;
          box.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: promptText }));
          method = "TEXTCONTENT_INPUT";
        }
      }
      return { ok: true, len: (box.innerText || box.value || "").trim().length, method };
    })()`;

    const typeRes = await browser.cdp.evalJs(typeJs, 10_000);
    if (!typeRes?.ok || !typeRes?.len) {
      return {
        outcome: "failed",
        tabUrl: state.url,
        browserBin: browser.browserBin || null,
        isHeadlessShell: Boolean(browser.isHeadlessShell),
        error: `Could not insert prompt into Gemini Enterprise composer: ${JSON.stringify(typeRes)}`,
      };
    }

    await sleep(500);

    const sendJs = `(() => {
      function deepAll(root, pred, out = []) {
        for (const el of root.querySelectorAll("*")) {
          if (pred(el)) out.push(el);
          if (el.shadowRoot) deepAll(el.shadowRoot, pred, out);
        }
        return out;
      }
      const sends = deepAll(document, (el) => {
        const tag = (el.tagName || "").toUpperCase();
        if (!["BUTTON", "MD-ICON-BUTTON", "MD-FILLED-ICON-BUTTON", "MD-FILLED-BUTTON", "MD-TEXT-BUTTON"].includes(tag) && el.getAttribute?.("role") !== "button") {
          return false;
        }
        const cls = (el.className || "").toString().toLowerCase();
        const aria = ((el.getAttribute && el.getAttribute("aria-label")) || "").trim();
        const title = ((el.getAttribute && el.getAttribute("title")) || "").trim();
        if (cls.includes("microphone") || /mic|stop|หยุด/i.test(aria)) return false;
        if (el.disabled || el.getAttribute?.("aria-disabled") === "true") return false;
        return (cls.includes("send-button") && !cls.includes("microphone"))
          || /^(ส่ง|send|submit|ส่งข้อความ|send message)$/i.test(aria)
          || /^(ส่ง|send|submit)$/i.test(title);
      });
      if (sends.length) {
        const btn = sends[sends.length - 1];
        const target = (btn.shadowRoot && btn.shadowRoot.querySelector("button")) || btn;
        target.focus?.();
        target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, composed: true }));
        target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, composed: true }));
        target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, composed: true }));
        target.click();
        return { sent: true, method: "CLICKED_SEND(" + btn.tagName + ")" };
      }
      const box = deepAll(document, (el) => el.getAttribute && el.getAttribute("role") === "textbox")[0];
      if (box) {
        box.focus();
        box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, composed: true, cancelable: true }));
        return { sent: true, method: "KEY_ENTER" };
      }
      return { sent: false };
    })()`;

    const sent = await browser.cdp.evalJs(sendJs, 10_000);
    if (!sent?.sent) {
      return {
        outcome: "failed",
        tabUrl: state.url,
        browserBin: browser.browserBin || null,
        isHeadlessShell: Boolean(browser.isHeadlessShell),
        error: "Could not click Send button on Gemini Enterprise",
      };
    }
    emit("sent", `Prompt submitted to Gemini Enterprise via ${sent.method}`);

    const deadline = Date.now() + Math.max(30, Number(timeoutSec) || 300) * 1000;
    let seenNew = false;
    let stableCount = 0;
    let prevSig = "";
    let lastTabUrl = state.url;

    await sleep(1800);
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        return {
          outcome: "cancelled",
          tabUrl: lastTabUrl,
          browserBin: browser.browserBin || null,
          isHeadlessShell: Boolean(browser.isHeadlessShell),
          error: "Cancelled by user",
        };
      }
      const st = await browser.cdp.evalJs(buildEnterpriseStateJs(), 10_000).catch(() => null);
      if (st) {
        if (st.url) lastTabUrl = st.url;
        if (st.isGen || st.count > before.count || st.lastHash !== before.lastHash) {
          seenNew = true;
        }
        if (seenNew && !st.isGen && st.lastLen > 0) {
          const sig = `${st.count}:${st.lastLen}:${st.lastHash}`;
          if (sig === prevSig) {
            stableCount += 1;
            if (stableCount >= 2) break;
          } else {
            prevSig = sig;
            stableCount = 0;
          }
        } else {
          stableCount = 0;
        }
      }
      await sleep(1500);
    }

    const extracted = await browser.cdp.evalJs(buildEnterpriseExtractJs(), 15_000).catch(() => null);
    if (extracted?.url) lastTabUrl = extracted.url;
    const answer = String(extracted?.text || "").trim();

    if (Date.now() >= deadline && !seenNew) {
      return {
        outcome: "timeout",
        tabUrl: lastTabUrl,
        browserBin: browser.browserBin || null,
        isHeadlessShell: Boolean(browser.isHeadlessShell),
        availableModels: modelInfo.availableModels,
        currentModel: modelInfo.currentModel,
        error: `Timed out after ${timeoutSec}s waiting for a new Gemini Enterprise response.`,
      };
    }

    return {
      outcome: "dom_done",
      tabUrl: lastTabUrl,
      usage: null,
      browserBin: browser.browserBin || null,
      isHeadlessShell: Boolean(browser.isHeadlessShell),
      autoApprovedPermissions: [],
      availableModels: modelInfo.availableModels,
      currentModel: modelInfo.currentModel,
      images: [],
      chips: [],
      answer: answer || "(Enterprise worker finished without text output)",
    };
  } finally {
    await browser.close().catch(() => {});
  }
}


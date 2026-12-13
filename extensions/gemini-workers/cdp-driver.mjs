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
  if (provider === "aipass") {
    return checkAipassStatus({ profileDir, startUrl, headless, timeoutMs });
  }
  const preferFullChrome =
    process.platform === "win32" && process.env.NOMSOD_GEMINI_WEB_HEADLESS_SHELL !== "1";
  const browser = await launchProfileBrowser({
    profileDir,
    headless,
    url: GEMINI_USAGE_URL,
    preferFullChrome,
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

export function findChromeBinary({ headless = false, preferFullChrome = false } = {}) {
  // For headless worker runs, prefer chrome-headless-shell if installed/configured (lower RAM/CPU, same Blink+V8),
  // unless caller requests full Chrome (e.g., gemini_web on Windows where headless-shell cannot decrypt app-bound session cookies).
  if (headless && !preferFullChrome && process.env.NOMSOD_HEADLESS_SHELL_DISABLE !== "1") {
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
        ws.on("error", () => {});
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

  isOpen() {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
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

const profileLaunchLocks = new Map();

function normalizeProfileLockKey(profileDir) {
  const resolved = path.resolve(String(profileDir || "")).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function waitPidsGone(pids, timeoutMs = 2500) {
  const list = [...pids].filter((p) => Number.isInteger(p) && p > 0);
  const deadline = Date.now() + timeoutMs;
  while (list.some(isPidAlive) && Date.now() < deadline) {
    await sleep(100);
  }
}

async function waitCookiesUnlocked(profileDir, timeoutMs = 3000) {
  if (process.platform !== "win32") return true;
  const candidates = [
    path.join(profileDir, "Default", "Network", "Cookies"),
    path.join(profileDir, "Default", "Cookies"),
  ];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let locked = false;
    for (const p of candidates) {
      let fd = null;
      try {
        fd = fs.openSync(p, "r");
      } catch (err) {
        if (err?.code === "EBUSY" || err?.code === "EPERM" || err?.code === "EACCES") {
          locked = true;
        }
      } finally {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch {}
        }
      }
    }
    if (!locked) return true;
    await sleep(150);
  }
  return false;
}

async function acquireCrossProcessProfileLock(profileDir, timeoutMs = 35_000) {
  const resolved = path.resolve(String(profileDir || "")).replace(/[\\/]+$/, "");
  const parentDir = path.dirname(resolved);
  const lockDir = path.join(parentDir, "." + path.basename(resolved) + ".launch.lock");
  const ownerFile = path.join(lockDir, "owner.json");
  try {
    fs.mkdirSync(parentDir, { recursive: true });
  } catch {
    return () => {};
  }
  const token = process.pid + "-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(lockDir);
      fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }), "utf8");
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") {
        return () => {};
      }
      let stale = false;
      try {
        const raw = JSON.parse(fs.readFileSync(ownerFile, "utf8"));
        const ageMs = Date.now() - Number(raw?.createdAt || 0);
        if (ageMs > 45_000 || (Number.isInteger(raw?.pid) && !isPidAlive(raw.pid))) {
          stale = true;
        }
      } catch {
        try {
          const st = fs.statSync(lockDir);
          if (Date.now() - st.mtimeMs > 45_000) stale = true;
        } catch {
          stale = true;
        }
      }
      if (stale) {
        try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
        continue;
      }
      await sleep(120);
    }
  }
  if (!acquired) return () => {};
  return () => {
    try {
      const raw = JSON.parse(fs.readFileSync(ownerFile, "utf8"));
      if (raw?.token && raw.token !== token) return;
    } catch {
      // ignore if owner file already removed
    }
    try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
  };
}

async function withProfileLaunchLock(profileDir, fn) {
  const key = normalizeProfileLockKey(profileDir);
  const prev = profileLaunchLocks.get(key) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const tail = prev.catch(() => {}).then(() => gate);
  profileLaunchLocks.set(key, tail);
  await prev.catch(() => {});
  const releaseFileLock = await acquireCrossProcessProfileLock(profileDir);
  try {
    return await fn();
  } finally {
    releaseFileLock();
    release();
    if (profileLaunchLocks.get(key) === tail) {
      profileLaunchLocks.delete(key);
    }
  }
}

export function killOrphanHeadlessForProfile(profileDir) {
  const targetKey = normalizeProfileLockKey(profileDir);
  if (!targetKey) return 0;
  const pids = new Set();
  try {
    if (process.platform === "win32") {
      const psScript = [
        "$ErrorActionPreference = 'SilentlyContinue'",
        "$target = [IO.Path]::GetFullPath($env:NOMSOD_TARGET_PROFILE).TrimEnd('\\').ToLowerInvariant()",
        "$procs = Get-CimInstance Win32_Process | Where-Object {",
        "  $cmd = $_.CommandLine",
        "  if (-not $cmd) { return $false }",
        "  $isShell = ($_.Name -ieq 'chrome-headless-shell.exe')",
        "  $isHeadlessRoot = (-not $isShell) -and ($cmd -match '(?i)(?:^|\\s)\\x22?--headless(?:=|\\s|\\x22|$)') -and ($cmd -notmatch '(?i)(?:^|\\s)--type=')",
        "  if (-not $isShell -and -not $isHeadlessRoot) { return $false }",
        "  $dir = $null",
        "  if ($cmd -match '(?i)\\x22--user-data-dir=([^\\x22]+)\\x22') { $dir = $Matches[1] }",
        "  elseif ($cmd -match '(?i)--user-data-dir=\\x22([^\\x22]+)\\x22') { $dir = $Matches[1] }",
        "  elseif ($cmd -match '(?i)--user-data-dir=(\\S+)') { $dir = $Matches[1] }",
        "  if ($dir) {",
        "    try { return [IO.Path]::GetFullPath($dir).TrimEnd('\\').ToLowerInvariant() -eq $target } catch { return $false }",
        "  }",
        "  return $false",
        "}",
        "foreach ($p in $procs) { Write-Output $p.ProcessId }",
      ].join("\n");
      const encoded = Buffer.from(psScript, "utf16le").toString("base64");
      const out = execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
        {
          env: { ...process.env, NOMSOD_TARGET_PROFILE: path.resolve(profileDir) },
          encoding: "utf8",
          windowsHide: true,
          timeout: 8000,
        },
      );
      for (const line of String(out || "").split(/\r?\n/)) {
        const pid = Number.parseInt(line.trim(), 10);
        if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) pids.add(pid);
      }
    } else {
      const out = execFileSync("ps", ["-eo", "pid=,args="], {
        encoding: "utf8",
        timeout: 4000,
      });
      const needle = "--user-data-dir=" + targetKey.toLowerCase();
      for (const line of String(out || "").split(/\r?\n/)) {
        const m = line.match(/^\s*(\d+)\s+(.+)$/);
        if (!m) continue;
        const pid = Number.parseInt(m[1], 10);
        const cmd = m[2];
        if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
        const isShell = cmd.includes("chrome-headless-shell");
        const isHeadlessRoot =
          !isShell && /(?:^|\s)["']?--headless(?:=|\s|["']|$)/.test(cmd) && !/(?:^|\s)--type=/.test(cmd);
        if (!isShell && !isHeadlessRoot) continue;
        const pos = cmd.toLowerCase().indexOf(needle);
        if (pos !== -1) {
          const endCh = cmd[pos + needle.length];
          const afterSlash = cmd[pos + needle.length + 1];
          const isBoundary =
            endCh === undefined ||
            endCh === " " ||
            endCh === "\t" ||
            endCh === '"' ||
            endCh === "'" ||
            (endCh === "/" && (afterSlash === undefined || afterSlash === " " || afterSlash === "\t" || afterSlash === '"' || afterSlash === "'"));
          if (isBoundary) {
            pids.add(pid);
          }
        }
      }
    }
  } catch {
    // ignore process enumeration errors
  }
  for (const pid of pids) {
    killPidTree(pid);
  }
  return pids.size;
}

async function requestGracefulBrowserClose(port, timeoutMs = 1500) {
  let browserCdp = null;
  try {
    const ver = await fetchJson(`http://127.0.0.1:${port}/json/version`, Math.min(timeoutMs, 1000));
    if (!ver?.webSocketDebuggerUrl) return false;
    browserCdp = new SimpleCdpClient(ver.webSocketDebuggerUrl);
    await browserCdp.connect(Math.min(timeoutMs, 1000));
    await browserCdp.send("Browser.close", {}, Math.min(timeoutMs, 1200)).catch(() => {});
    return true;
  } catch {
    return false;
  } finally {
    try {
      browserCdp?.close();
    } catch {
      // ignore
    }
  }
}

async function releaseSharedDaemonIfEmpty(profileDir, port, pid, child = null, closedTargetId = null) {
  await withProfileLaunchLock(profileDir, async () => {
    const cur = readDaemonState(profileDir);
    if (cur && cur.port !== port) return;
    let endpointReachable = false;
    const waitCloseDeadline = Date.now() + 1500;
    while (true) {
      try {
        const remaining = await fetchJson("http://127.0.0.1:" + port + "/json/list", 1500);
        endpointReachable = true;
        const pages = Array.isArray(remaining) ? remaining.filter((t) => t.type === "page") : [];
        // /json/close returns asynchronously ("Target is closing") while heavy SPAs finish unloading;
        // exclude closedTargetId so our own closing tab never masks an empty daemon.
        const otherPages = closedTargetId ? pages.filter((t) => t.id !== closedTargetId) : pages;
        if (otherPages.length > 0) {
          return;
        }
        const closingStillListed = Boolean(closedTargetId && pages.some((t) => t.id === closedTargetId));
        if (!closingStillListed || Date.now() >= waitCloseDeadline) {
          break;
        }
        await sleep(100);
      } catch {
        endpointReachable = false;
        // Browser already exited or endpoint is wedged; verify PID exits before deleting daemon state.
        break;
      }
    }
    const targetPid = pid || cur?.pid || null;
    if (endpointReachable) {
      // Request clean shutdown so Cookies SQLite WAL flushes before forced termination fallback.
      await requestGracefulBrowserClose(port, 1500);
    }
    const isStillRunning = () => (child ? child.exitCode === null : Boolean(targetPid && isPidAlive(targetPid)));
    for (let i = 0; i < 15 && isStillRunning(); i++) {
      await sleep(100);
    }
    if (isStillRunning() && targetPid) {
      killPidTree(targetPid);
    }
    if (targetPid) {
      await waitPidsGone([targetPid], 2500);
    }
    await waitCookiesUnlocked(profileDir, 2500);
    clearDaemonState(profileDir, port);
  });
}

export async function stopSharedHeadlessDaemon(profileDir) {
  const st = readDaemonState(profileDir);
  let killed = false;
  try {
    if (st?.port) {
      await requestGracefulBrowserClose(st.port, 1200);
      if (st?.pid) {
        await waitPidsGone([st.pid], 800);
      }
    }
    if (st?.pid && isPidAlive(st.pid)) {
      killPidTree(st.pid);
      killed = true;
    } else if (st?.pid) {
      killed = true;
    }
    if (killOrphanHeadlessForProfile(profileDir) > 0) {
      killed = true;
    }
    if (st?.pid) {
      await waitPidsGone([st.pid], 2500);
    }
    if (killed) {
      await waitCookiesUnlocked(profileDir, 3000);
    }
  } catch {
    // ignore
  } finally {
    if (st) clearDaemonState(profileDir, st.port);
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

async function tryAttachNewTab(profileDir, url, { preferFullChrome = false } = {}) {
  const st = readDaemonState(profileDir);
  if (!st || !st.headless) return null;
  if (
    preferFullChrome &&
    (st.isHeadlessShell || (st.browserBin && isHeadlessShellBinary(st.browserBin)))
  ) {
    return null;
  }
  let alive = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const ver = await fetchJson(`http://127.0.0.1:${st.port}/json/version`, 2000);
      if (ver?.Browser) {
        alive = true;
        break;
      }
    } catch {
      // retry once before tearing down daemon to tolerate brief CPU/GC stalls
    }
    if (attempt === 0) await sleep(250);
  }
  if (!alive) {
    // Terminate the unresponsive daemon instead of clearing its PID file and leaking a Cookies DB lock.
    if (st.pid) {
      killPidTree(st.pid);
      await waitPidsGone([st.pid], 2500);
    }
    await waitCookiesUnlocked(profileDir, 2500);
    clearDaemonState(profileDir, st.port);
    return null;
  }

  const target = await openTabOnPort(st.port, url);
  if (!target) {
    if (st.pid) {
      killPidTree(st.pid);
      await waitPidsGone([st.pid], 2500);
    }
    await waitCookiesUnlocked(profileDir, 2500);
    clearDaemonState(profileDir, st.port);
    return null;
  }

  const cdp = new SimpleCdpClient(target.webSocketDebuggerUrl);
  try {
    await cdp.connect();
    await cdp.send("Page.enable").catch(() => {});
    await cdp.send("DOM.enable").catch(() => {});
    await cdp.send("Runtime.enable").catch(() => {});
  } catch (err) {
    cdp.close();
    await closeTabOnPort(st.port, target.id).catch(() => {});
    throw err;
  }

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      await closeTabOnPort(st.port, target.id);
    } catch {
      // ignore
    }
    cdp.close();
    await releaseSharedDaemonIfEmpty(profileDir, st.port, st.pid || null, null, target.id);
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
  preferFullChrome = false,
}) {
  return withProfileLaunchLock(profileDir, async () => {
  const useHeadlessBin = Boolean(headless && !detach);
  const chromeBin = findChromeBinary({ headless: useHeadlessBin, preferFullChrome });
  const isHeadlessShell = isHeadlessShellBinary(chromeBin);
  fs.mkdirSync(profileDir, { recursive: true });

  // Visible Takeover Login needs exclusive profile lock -> stop any headless daemon first
  if (detach || !headless) {
    await stopSharedHeadlessDaemon(profileDir);
  } else {
    if (preferFullChrome && !isHeadlessShell) {
      const existingDaemon = readDaemonState(profileDir);
      if (
        existingDaemon &&
        (existingDaemon.isHeadlessShell ||
          (existingDaemon.browserBin && isHeadlessShellBinary(existingDaemon.browserBin)))
      ) {
        await stopSharedHeadlessDaemon(profileDir);
      }
    }
    // Multi-Tab Chrome Pool: attach a new tab to the already-running headless Chrome for this profile
    const attached = await tryAttachNewTab(profileDir, url, { preferFullChrome });
    if (attached) return attached;
    // Sweep any orphaned headless instance still holding this profile's Cookies DB before spawning a new one.
    if (killOrphanHeadlessForProfile(profileDir) > 0) {
      await waitCookiesUnlocked(profileDir, 3000);
    }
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
          let wantedHost = "";
          try {
            wantedHost = new URL(url).hostname.toLowerCase();
          } catch {
            // ignore
          }
          pageTarget =
            (wantedHost &&
              targets.find(
                (t) =>
                  t.type === "page" &&
                  t.webSocketDebuggerUrl &&
                  String(t.url || "").toLowerCase().includes(wantedHost)
              )) ||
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
    try {
      await cdp.connect();
      await cdp.send("Page.enable").catch(() => {});
      await cdp.send("DOM.enable").catch(() => {});
      await cdp.send("Runtime.enable").catch(() => {});
    } catch (err) {
      cdp.close();
      killPidTree(child.pid);
      await waitPidsGone([child.pid], 2500);
      await waitCookiesUnlocked(profileDir, 2000);
      if (headless) clearDaemonState(profileDir, port);
      throw err;
    }

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      if (headless && pageTarget.id) {
        try {
          await closeTabOnPort(port, pageTarget.id);
        } catch {
          // ignore
        }
        cdp.close();
        await releaseSharedDaemonIfEmpty(profileDir, port, child.pid, child, pageTarget.id);
        return;
      }
      try {
        await cdp.send("Browser.close", {}, 3000).catch(() => {});
      } catch {
        // ignore
      }
      cdp.close();
      for (let i = 0; i < 10 && child.exitCode === null; i++) {
        await sleep(150);
      }
      if (child.exitCode === null) {
        killPidTree(child.pid);
        await waitPidsGone([child.pid], 2500);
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
      const attached = await tryAttachNewTab(profileDir, url, { preferFullChrome });
      if (attached) return attached;
      if (err?.exitCode === 21) {
        if (killOrphanHeadlessForProfile(profileDir) > 0) {
          await waitCookiesUnlocked(profileDir, 3000);
        } else {
          await sleep(800);
        }
        return await attemptLaunch();
      }
    }
    throw err;
  }
  });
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
      if (/^(งาน|tasks?)$/i.test(txt)) {
        const selected = el.getAttribute("aria-selected") === "true" || el.getAttribute("aria-pressed") === "true" || el.classList.contains("selected") || el.classList.contains("active");
        if (!selected) el.click();
        return { found: true, label: txt, alreadySelected: selected };
      }
    }
    return { found: false };
  })()`;
}

function buildSwitchToChatModeJs() {
  return `(() => {
    const isVisible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const candidates = Array.from(document.querySelectorAll('button.gem-segmented-button-action, button, [role="tab"], [role="radio"], [role="button"]'));
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      const txt = (el.innerText || el.textContent || "").trim();
      if (/^(แชท|chat)$/i.test(txt)) {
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
      'elicitations',
      '.elicitations-container',
      'follow-up button',
      '.follow-up-actions',
    ].join(",");

    const BT = String.fromCharCode(96);
    const MATH_SELECTOR = '[data-math], [data-latex], [data-tex], .math-inline, .math-block, .katex-display, .katex, mjx-container, math';
    const MATH_INTERNAL_SELECTOR = '.katex-html, .katex-mathml, mjx-assistive-mml';

    const stripZw = (s) => String(s || "").replace(/[\\u200b\\ufeff]/g, "");

    const cleanInlineText = (s) =>
      stripZw(s)
        .replace(/\\r\\n?/g, "\\n")
        .replace(/[ \\t]+\\n/g, "\\n")
        .replace(/\\n[ \\t]+/g, "\\n")
        .replace(/[ \\t]{2,}/g, " ")
        .replace(/\\n{3,}/g, "\\n\\n")
        .trim();

    const wrapInline = (open, close, s) => {
      if (!s || !s.trim()) return s || "";
      const m = s.match(/^(\\s*)([\\s\\S]*?)(\\s*)$/);
      const core = m[2];
      if (!core.includes("\\n")) return m[1] + open + core + close + m[3];
      const wrapped = core
        .split("\\n")
        .map((ln) => {
          const lm = ln.match(/^([ \\t]*)([\\s\\S]*?)([ \\t]*)$/);
          return lm[2] ? lm[1] + open + lm[2] + close + lm[3] : ln;
        })
        .join("\\n");
      return m[1] + wrapped + m[3];
    };

    const isBlockMathEl = (el, forceBlock) => {
      if (forceBlock) return true;
      if (!el || el.nodeType !== 1) return false;
      if (el.tagName === "DIV") return true;
      if (el.getAttribute && el.getAttribute("display") === "block") return true;
      const cls = typeof el.className === "string" ? el.className : "";
      if (/\\b(math-block|katex-display)\\b/.test(cls)) return true;
      if (el.querySelector && el.querySelector('.katex-display, math[display="block"]')) return true;
      return false;
    };

    const extractMathMd = (el, forceBlock) => {
      if (!el || el.nodeType !== 1) return "";
      let tex =
        el.getAttribute("data-math") ||
        el.getAttribute("data-latex") ||
        el.getAttribute("data-tex") ||
        "";
      if (!tex && el.querySelector) {
        const ann = el.querySelector('annotation[encoding="application/x-tex"], annotation, script[type^="math/tex"]');
        if (ann) tex = ann.textContent || "";
      }
      tex = stripZw(tex).replace(/\\r\\n?/g, "\\n").trim();
      if (!tex) {
        const clone = el.cloneNode(true);
        if (clone.querySelectorAll) {
          clone.querySelectorAll(".katex-mathml, mjx-assistive-mml").forEach((n) => n.remove());
        }
        return stripZw(clone.textContent || "").replace(/\\s+/g, " ").trim();
      }
      if (isBlockMathEl(el, forceBlock) || tex.includes("\\n")) {
        return "$$\\n" + tex + "\\n$$";
      }
      return "$" + tex + "$";
    };

    const extractCodeBlockMd = (el) => {
      const pre = el.tagName === "PRE" ? el : el.querySelector("pre");
      if (!pre) return "";
      const codeEl = pre.querySelector("code");
      const cls = (codeEl && typeof codeEl.className === "string" ? codeEl.className : "") ||
        (typeof pre.className === "string" ? pre.className : "");
      let lang = (cls.match(/language-([\\w+#.-]+)/i) || [])[1] || "";
      if (!lang && el !== pre) {
        const labelEl = el.querySelector(".code-block-decoration span, .header span, [data-test-id='code-language']");
        const cand = stripZw(labelEl ? labelEl.textContent : "").trim();
        if (cand && cand.length <= 24 && /^[a-z0-9_+#.-]+$/i.test(cand) && !CHROME_BTN_RE.test(cand)) {
          lang = cand.toLowerCase();
        }
      }
      const body = stripZw(codeEl ? codeEl.textContent : (pre.innerText || pre.textContent || "")).replace(/\\r\\n?/g, "\\n").replace(/\\n+$/, "");
      if (!body.trim()) return "";
      const fence = BT.repeat(body.includes(BT.repeat(3)) ? 4 : 3);
      return fence + lang + "\\n" + body + "\\n" + fence;
    };

    const preservesNewline = (el) => {
      if (!el || !window.getComputedStyle) return false;
      const ws = window.getComputedStyle(el).whiteSpace || "";
      return /^(pre|pre-wrap|pre-line|break-spaces)$/i.test(ws);
    };

    const renderInline = (node) => {
      if (!node) return "";
      if (node.nodeType === 3) {
        const raw = stripZw(node.textContent || "");
        return preservesNewline(node.parentElement)
          ? raw.replace(/\\r\\n?/g, "\\n").replace(/[ \\t]+/g, " ")
          : raw.replace(/[\\t\\r\\n ]+/g, " ");
      }
      if (node.nodeType !== 1) return "";
      const tag = node.tagName;
      if (SKIP_TAG.has(tag)) return "";
      if (node.matches && (node.matches(SKIP_SELECTOR) || node.matches(MATH_INTERNAL_SELECTOR))) return "";
      if (tag === "BUTTON" || node.getAttribute("role") === "button") return "";
      if (tag === "BR") return "\\n";
      if (node.matches && node.matches(MATH_SELECTOR)) {
        return extractMathMd(node, false);
      }
      if (tag === "CODE") {
        const raw = stripZw(node.textContent || "").replace(/\\r\\n?/g, " ").replace(/\\n/g, " ");
        if (!raw) return "";
        const ticks = raw.includes(BT) ? BT + BT : BT;
        const pad = raw.startsWith(BT) || raw.endsWith(BT) ? " " : "";
        return ticks + pad + raw + pad + ticks;
      }
      let out = "";
      for (const ch of Array.from(node.childNodes)) {
        out += renderInline(ch);
      }
      if (tag === "STRONG" || tag === "B") return wrapInline("**", "**", out);
      if (tag === "EM" || tag === "I") return wrapInline("*", "*", out);
      if (tag === "DEL" || tag === "S" || tag === "STRIKE") return wrapInline("~~", "~~", out);
      if (tag === "U") return wrapInline("<u>", "</u>", out);
      if (tag === "SUP") return wrapInline("<sup>", "</sup>", out);
      if (tag === "SUB") return wrapInline("<sub>", "</sub>", out);
      if (tag === "A") {
        const href = (node.getAttribute("href") || "").trim();
        const label = cleanInlineText(out);
        if (!href) return out;
        return label ? "[" + label + "](" + href + ")" : href;
      }
      return out;
    };

    const renderTable = (tableEl) => {
      const rows = Array.from(tableEl.querySelectorAll("tr")).filter((tr) => tr.closest("table") === tableEl);
      if (!rows.length) return "";
      const matrix = [];
      let aligns = null;
      for (let r = 0; r < rows.length; r++) {
        const cells = Array.from(rows[r].children).filter((c) => c.tagName === "TH" || c.tagName === "TD");
        if (!cells.length) continue;
        const vals = cells.map((c) =>
          cleanInlineText(renderInline(c))
            .replace(/\\n+/g, " ")
            .replace(/\\|/g, "\\\\|")
        );
        if (matrix.length === 0) {
          aligns = cells.map((c) => {
            const al = ((c.style && c.style.textAlign) || c.getAttribute("align") || "").toLowerCase();
            if (al === "center") return ":---:";
            if (al === "right" || al === "end") return "---:";
            if (al === "left" || al === "start") return ":---";
            return "---";
          });
        }
        matrix.push(vals);
      }
      if (!matrix.length) return "";
      const colCount = Math.max(...matrix.map((r) => r.length));
      const padRow = (r) => {
        const copy = r.slice();
        while (copy.length < colCount) copy.push("");
        return "| " + copy.join(" | ") + " |";
      };
      const sep = [];
      for (let i = 0; i < colCount; i++) sep.push((aligns && aligns[i]) || "---");
      const out = [padRow(matrix[0]), "| " + sep.join(" | ") + " |"];
      for (let r = 1; r < matrix.length; r++) out.push(padRow(matrix[r]));
      return out.join("\\n");
    };

    const renderBlockquote = (bqEl) => {
      const parts = [];
      let inlineBuf = "";
      const flushInline = () => {
        const t = cleanInlineText(inlineBuf);
        if (t) parts.push(t);
        inlineBuf = "";
      };
      for (const ch of Array.from(bqEl.childNodes)) {
        if (ch.nodeType === 1) {
          const t = ch.tagName;
          if (SKIP_TAG.has(t) || (ch.matches && ch.matches(SKIP_SELECTOR))) continue;
          if (t === "UL" || t === "OL") {
            flushInline();
            const lm = renderList(ch, "");
            if (lm) parts.push(lm);
            continue;
          }
          if (t === "PRE" || (t === "CODE-BLOCK" && ch.querySelector("pre"))) {
            flushInline();
            const cm = extractCodeBlockMd(ch);
            if (cm) parts.push(cm);
            continue;
          }
          if (t === "TABLE") {
            flushInline();
            const tm = renderTable(ch);
            if (tm) parts.push(tm);
            continue;
          }
          if (t === "BLOCKQUOTE") {
            flushInline();
            const bm = renderBlockquote(ch);
            if (bm) parts.push(bm);
            continue;
          }
          if (/^H[1-6]$/.test(t)) {
            flushInline();
            const ht = cleanInlineText(renderInline(ch));
            if (ht) parts.push("#".repeat(Number(t[1])) + " " + ht);
            continue;
          }
          if (t === "P" || t === "DIV") {
            flushInline();
            const pt = cleanInlineText(renderInline(ch));
            if (pt) parts.push(pt);
            continue;
          }
        }
        inlineBuf += renderInline(ch);
      }
      flushInline();
      if (!parts.length) return "";
      return parts.join("\\n\\n").split("\\n").map((ln) => (ln ? "> " + ln : ">")).join("\\n");
    };

    const renderList = (listEl, baseIndent) => {
      const isOl = listEl.tagName === "OL";
      const startAttr = parseInt(listEl.getAttribute("start") || "1", 10);
      let num = Number.isFinite(startAttr) ? startAttr : 1;
      const items = Array.from(listEl.children).filter((c) => c.tagName === "LI");
      const lines = [];
      for (const li of items) {
        if (li.matches && li.matches(SKIP_SELECTOR)) continue;
        const valAttr = parseInt(li.getAttribute("value") || "", 10);
        if (isOl && Number.isFinite(valAttr)) num = valAttr;
        const marker = isOl ? (num++ + ". ") : "- ";
        const contIndent = baseIndent + " ".repeat(marker.length);
        const segs = [];
        let inlineBuf = "";
        const flushInline = () => {
          const t = cleanInlineText(inlineBuf);
          if (t) segs.push({ kind: "text", val: t });
          inlineBuf = "";
        };
        const collectLiChildren = (parent) => {
          for (const ch of Array.from(parent.childNodes)) {
            if (ch.nodeType === 1) {
              const t = ch.tagName;
              if (SKIP_TAG.has(t) || (ch.matches && (ch.matches(SKIP_SELECTOR) || ch.matches(MATH_INTERNAL_SELECTOR)))) continue;
              if (t === "UL" || t === "OL") {
                flushInline();
                const nested = renderList(ch, contIndent);
                if (nested) segs.push({ kind: "raw", val: nested });
                continue;
              }
              if (t === "PRE" || (t === "CODE-BLOCK" && ch.querySelector("pre"))) {
                flushInline();
                const cm = extractCodeBlockMd(ch);
                if (cm) segs.push({ kind: "text", val: cm });
                continue;
              }
              if (t === "TABLE") {
                flushInline();
                const tm = renderTable(ch);
                if (tm) segs.push({ kind: "text", val: tm });
                continue;
              }
              if (t === "BLOCKQUOTE") {
                flushInline();
                const bm = renderBlockquote(ch);
                if (bm) segs.push({ kind: "text", val: bm });
                continue;
              }
              if (ch.matches && ch.matches(MATH_SELECTOR) && isBlockMathEl(ch, false)) {
                flushInline();
                const mm = extractMathMd(ch, true);
                if (mm) segs.push({ kind: "text", val: mm });
                continue;
              }
              if (t === "P" || t === "DIV" || /^H[1-6]$/.test(t)) {
                if (ch.querySelector && ch.querySelector("ul, ol, pre, code-block, table, blockquote")) {
                  flushInline();
                  collectLiChildren(ch);
                } else {
                  flushInline();
                  const pt = cleanInlineText(renderInline(ch));
                  if (pt) segs.push({ kind: "text", val: /^H[1-6]$/.test(t) ? ("**" + pt + "**") : pt });
                }
                continue;
              }
            }
            inlineBuf += renderInline(ch);
          }
        };
        collectLiChildren(li);
        flushInline();
        if (!segs.length) continue;
        let firstLinePlaced = false;
        for (const seg of segs) {
          if (seg.kind === "raw") {
            if (!firstLinePlaced) {
              lines.push(baseIndent + marker.trimEnd());
              firstLinePlaced = true;
            }
            lines.push(seg.val);
          } else {
            const subLines = seg.val.split("\\n");
            for (const sl of subLines) {
              if (!firstLinePlaced) {
                lines.push(baseIndent + marker + sl);
                firstLinePlaced = true;
              } else {
                lines.push(sl ? (contIndent + sl) : "");
              }
            }
          }
        }
      }
      return lines.join("\\n");
    };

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

      if (node.matches && node.matches(MATH_INTERNAL_SELECTOR)) return;

      if (node.matches && node.matches(".follow-up-text")) {
        const ft = cleanInlineText(renderInline(node));
        if (ft && !CHROME_BTN_RE.test(ft)) blocks.push(wrapInline("**", "**", ft));
        return;
      }

      if (tag === "HR") {
        blocks.push("---");
        return;
      }

      if (tag === "PRE" || (tag === "CODE-BLOCK" && node.querySelector("pre"))) {
        const fenced = extractCodeBlockMd(node);
        if (fenced) blocks.push(fenced);
        return;
      }

      if (node.matches && node.matches(MATH_SELECTOR)) {
        const mm = extractMathMd(node, false);
        if (mm) blocks.push(mm);
        return;
      }

      if (tag === "TABLE" && !node.querySelector('img, button:not([aria-label*="copy" i]):not([aria-label*="คัดลอก"])')) {
        const tm = renderTable(node);
        if (tm) blocks.push(tm);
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

      if ((tag === "UL" || tag === "OL") && !node.querySelector('img')) {
        const mdList = renderList(node, "");
        if (mdList) {
          blocks.push(mdList);
          return;
        }
      }

      // Leaf-ish text block (<p>, <h1>..<h6>, <blockquote>) with no nested images/buttons/code/tables
      if (/^(P|H1|H2|H3|H4|H5|H6|BLOCKQUOTE)$/.test(tag) && !node.querySelector('img, button, [role="button"], pre, code-block, table')) {
        if (tag === "BLOCKQUOTE") {
          const bq = renderBlockquote(node);
          if (bq && !CHROME_BTN_RE.test(bq)) blocks.push(bq);
          return;
        }
        const txt = cleanInlineText(renderInline(node));
        if (txt && !CHROME_BTN_RE.test(txt)) {
          if (/^H[1-6]$/.test(tag)) {
            blocks.push("#".repeat(Number(tag[1])) + " " + txt.replace(/\\n+/g, " "));
          } else {
            blocks.push(txt);
          }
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

function normalizeEffortKey(raw) {
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase();
  if (!norm) return null;
  if (norm === "low" || norm === "ต่ำ") return "low";
  if (norm === "medium" || norm === "med" || norm === "ปานกลาง") return "medium";
  if (norm === "high" || norm === "สูง") return "high";
  return null;
}

export async function discoverAndOptionallySelectModel(cdp, desiredModel, emit, desiredEffort = null) {
  const closeOverlays = async () => {
    for (let i = 0; i < 2; i++) {
      const hasOpen = await cdp.evalJs(`(() => {
        return Array.from(document.querySelectorAll('gem-menu-item, .cdk-overlay-pane [role="menuitemradio"], .cdk-overlay-container [role="menuitemradio"]'))
          .some((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
      })()`).catch(() => false);
      if (!hasOpen) break;
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }).catch(() => {});
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }).catch(() => {});
      await sleep(180);
    }
  };
  const findModelBtn = () => cdp.evalJs(`(() => {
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
          return txt && txt.length >= 2 && txt.length <= 36 && !/^(ส่ง|send|งาน|tasks?|แชท|chat|เครื่องมือ|tools|แนบ|upload)/i.test(txt) && (b.getAttribute("aria-haspopup") || b.querySelector("mat-icon, svg"));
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

  try {
    const btnInfo = await findModelBtn();
    if (!btnInfo?.found) return { currentModel: null, availableModels: [], currentEffort: null };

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
      const hasLockIcon = (el) => Array.from(el.querySelectorAll("mat-icon")).some((m) => {
        const name = (m.getAttribute("fonticon") || m.getAttribute("data-mat-icon-name") || m.textContent || "").trim().toLowerCase();
        return name === "lock" || name === "lock_outline";
      });
      const items = Array.from(document.querySelectorAll(
        'gem-menu-item[role="menuitemradio"], [data-test-id^="bard-mode-option-"], .cdk-overlay-container [role="menuitemradio"], .cdk-overlay-container [role="option"], .cdk-overlay-container button.bard-mode-list-button'
      )).filter((el) => isVisible(el) && !el.closest(".submenu-container"));
      const seen = new Set();
      const models = [];
      let selectedTarget = null;
      const desired = ${JSON.stringify(String(desiredModel || "").trim().toLowerCase())};
      for (const el of items) {
        const testId = String(el.getAttribute("data-test-id") || "");
        const hasPopup = el.getAttribute("aria-haspopup");
        if (hasPopup === "true" || hasPopup === "menu") continue;
        if (/upsell|sign-in/i.test(testId) || el.getAttribute("aria-disabled") === "true" || el.disabled || hasLockIcon(el)) continue;
        const lines = (el.innerText || el.textContent || "").split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
        if (!lines.length) continue;
        let label = lines[0].slice(0, 60);
        let description = lines.slice(1).join(" · ").slice(0, 120);
        // Gemini Web (TH/EN) often puts short model name on line 2 (e.g. "ความช่วยเหลือในเรื่องทั่วๆ ไป\\n4 Hydrogen")
        if (lines.length >= 2 && lines[1].length <= 28 && lines[0].length > lines[1].length) {
          label = lines[1].slice(0, 60);
          description = lines[0].slice(0, 120);
        }
        if (!label || /^(ระดับการคิด|thinking\\s*(effort|level)|reasoning\\s*effort)$/i.test(label)) continue;
        if (seen.has(label.toLowerCase())) continue;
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
      await sleep(450);
    }

    let selectedEffort = null;
    const targetEffort = normalizeEffortKey(desiredEffort);
    if (targetEffort) {
      const menuStillOpen = await cdp.evalJs(`(() => {
        return Array.from(document.querySelectorAll('gem-menu-item[role="menuitemradio"], [data-test-id^="bard-mode-option-"], .cdk-overlay-pane [role="menuitemradio"]'))
          .some((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !el.closest(".submenu-container"); });
      })()`).catch(() => false);
      if (!menuStillOpen) {
        const reopenedBtn = await findModelBtn();
        if (reopenedBtn?.found) {
          await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: reopenedBtn.x, y: reopenedBtn.y, button: "left", clickCount: 1 });
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: reopenedBtn.x, y: reopenedBtn.y, button: "left", clickCount: 1 });
          await sleep(600);
        }
      }

      const effortTrigger = await cdp.evalJs(`(() => {
        const isVisible = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const items = Array.from(document.querySelectorAll(
          'gem-menu-item[role="menuitem"], .cdk-overlay-pane [role="menuitem"][aria-haspopup="true"], .cdk-overlay-pane [role="menuitem"][aria-haspopup="menu"], .cdk-overlay-container [role="menuitem"][aria-haspopup="true"], .cdk-overlay-container [role="menuitem"][aria-haspopup="menu"]'
        )).filter((el) => isVisible(el) && !el.closest(".submenu-container"));
        const isEligible = (el) => {
          const testId = String(el.getAttribute("data-test-id") || "");
          if (/upsell|sign-in/i.test(testId) || el.getAttribute("aria-disabled") === "true" || el.disabled) return false;
          return true;
        };
        const txtOf = (el) => (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
        let match = items.find((el) => isEligible(el) && (/ระดับการคิด|thinking\\s*(effort|level)?|reasoning\\s*effort|\\beffort\\b/i.test(txtOf(el)) || /effort|thinking/i.test(el.getAttribute("data-test-id") || "")));
        if (!match) {
          match = items.find((el) => isEligible(el) && (el.getAttribute("aria-haspopup") === "true" || el.getAttribute("aria-haspopup") === "menu") && Array.from(el.querySelectorAll("mat-icon")).some((m) => /arrow_right|chevron_right/i.test((m.getAttribute("fonticon") || m.getAttribute("data-mat-icon-name") || m.textContent || "").trim())));
        }
        if (!match) return null;
        const r = match.getBoundingClientRect();
        return {
          label: txtOf(match).slice(0, 60),
          x: Math.round(r.left + r.width / 2),
          y: Math.round(r.top + r.height / 2),
        };
      })()`).catch(() => null);

      if (!effortTrigger) {
        emit?.("effort_warn", `Thinking effort "${targetEffort}" is not available for model "${selectedLabel || btnInfo.currentModel || "default"}"; continuing with default`);
      } else {
        const readSubmenuOptions = () => cdp.evalJs(`(() => {
          const isVisible = (el) => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const hasLockIcon = (el) => Array.from(el.querySelectorAll("mat-icon")).some((m) => {
            const name = (m.getAttribute("fonticon") || m.getAttribute("data-mat-icon-name") || m.textContent || "").trim().toLowerCase();
            return name === "lock" || name === "lock_outline";
          });
          const raw = Array.from(document.querySelectorAll(
            '.submenu-container gem-menu-item[role="menuitemradio"], .submenu-container [role="menuitemradio"], .submenu-container [role="menuitem"]'
          )).filter(isVisible);
          const seen = new Set();
          const out = [];
          for (const el of raw) {
            const r = el.getBoundingClientRect();
            const key = Math.round(r.left) + "," + Math.round(r.top);
            if (seen.has(key)) continue;
            seen.add(key);
            const lines = (el.innerText || el.textContent || "").split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
            if (!lines.length) continue;
            out.push({
              firstLine: lines[0].slice(0, 60),
              fullText: lines.join(" ").slice(0, 140),
              checked: el.getAttribute("aria-checked") === "true",
              disabled: el.getAttribute("aria-disabled") === "true" || Boolean(el.disabled) || hasLockIcon(el),
              x: Math.round(r.left + r.width / 2),
              y: Math.round(r.top + r.height / 2),
            });
          }
          return out;
        })()`).catch(() => []);

        await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: effortTrigger.x, y: effortTrigger.y });
        let subOpts = [];
        for (let i = 0; i < 5; i++) {
          await sleep(150);
          subOpts = await readSubmenuOptions();
          if (subOpts.length > 0) break;
        }
        if (subOpts.length === 0) {
          await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: effortTrigger.x, y: effortTrigger.y, button: "left", clickCount: 1 });
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: effortTrigger.x, y: effortTrigger.y, button: "left", clickCount: 1 });
          for (let i = 0; i < 5; i++) {
            await sleep(150);
            subOpts = await readSubmenuOptions();
            if (subOpts.length > 0) break;
          }
        }

        const matchesEffort = (opt) => {
          const f = String(opt.firstLine || "").trim().toLowerCase();
          const full = String(opt.fullText || "").trim().toLowerCase();
          if (targetEffort === "low") {
            return f === "ต่ำ" || /^low(?:\b|$)/i.test(f) || full.includes("รวดเร็วและมีประสิทธิภาพ") || full.includes("fast and efficient");
          }
          if (targetEffort === "medium") {
            return f === "ปานกลาง" || /^medium(?:\b|$)/i.test(f) || full.includes("ความลึกในระดับที่สมดุล") || full.includes("balanced");
          }
          if (targetEffort === "high") {
            return f === "สูง" || /^high(?:\b|$)/i.test(f) || full.includes("ละเอียดเป็นพิเศษ") || full.includes("extra thorough") || /\bthorough\b/i.test(full);
          }
          return false;
        };

        const chosenOpt = subOpts.find((o) => !o.disabled && matchesEffort(o));
        if (chosenOpt) {
          if (chosenOpt.checked) {
            selectedEffort = targetEffort;
            emit?.("effort", `Thinking effort already "${chosenOpt.firstLine}" (${targetEffort})`);
          } else {
            await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: chosenOpt.x, y: chosenOpt.y });
            await sleep(80);
            await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: chosenOpt.x, y: chosenOpt.y, button: "left", clickCount: 1 });
            await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: chosenOpt.x, y: chosenOpt.y, button: "left", clickCount: 1 });
            selectedEffort = targetEffort;
            emit?.("effort", `Selected thinking effort "${chosenOpt.firstLine}" (${targetEffort})`);
            await sleep(350);
          }
        } else {
          emit?.("effort_warn", `Could not find thinking effort "${targetEffort}" option in submenu (found=${subOpts.length}); continuing with default`);
        }
      }
    }

    await closeOverlays();

    return {
      currentModel: selectedLabel || btnInfo.currentModel || null,
      availableModels: Array.isArray(menuRes?.models) ? menuRes.models : [],
      currentEffort: selectedEffort,
    };
  } catch {
    await closeOverlays().catch(() => {});
    return { currentModel: null, availableModels: [], currentEffort: null };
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
  thinkingEffort = null,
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
  if (provider === "aipass") {
    return runAipassWorker({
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

  const preferFullChrome =
    process.platform === "win32" && process.env.NOMSOD_GEMINI_WEB_HEADLESS_SHELL !== "1";
  const browser = await launchProfileBrowser({
    profileDir,
    headless,
    url: startUrl,
    preferFullChrome,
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

    // 1.5 Switch to Tasks ("งาน") or Chat ("แชท") mode on fresh chats (existing threads retain their mode)
    if (!isResuming) {
      let sw = null;
      const modeDeadline = Date.now() + 4000;
      const switchJs = tasksMode ? buildSwitchToTasksModeJs() : buildSwitchToChatModeJs();
      while (Date.now() < modeDeadline) {
        sw = await browser.cdp.evalJs(switchJs);
        if (sw?.found) break;
        await sleep(300);
      }
      if (sw?.found) {
        emit("mode", `Switched to "${sw.label}" mode (alreadySelected=${Boolean(sw.alreadySelected)})`);
        await sleep(sw.alreadySelected ? 250 : 700);
      } else if (tasksMode) {
        emit("mode_warn", 'Tasks ("งาน") toggle button not found on page; continuing in current mode');
      }
    }

    // 1.6 Discover this account's live available models & select requested model (and chat thinking effort) if specified
    const modelInfo = await discoverAndOptionallySelectModel(
      browser.cdp,
      selectedModel,
      emit,
      !tasksMode ? thinkingEffort : null
    );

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
        currentEffort: modelInfo.currentEffort || null,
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
      currentEffort: modelInfo.currentEffort || null,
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
const AIPASS_CHAT_URL = "https://de.aipass.net/chat";

function isEnterprisePortalUrl(url) {
  return typeof url === "string" && /^https:\/\/de\.aipass\.net\/ge\/open(?:[/?#]|$)/i.test(url.trim());
}

function isEnterpriseDirectUrl(url) {
  return typeof url === "string" && /^https:\/\/vertexaisearch\.cloud\.google\//i.test(url.trim());
}

function isEnterpriseUrl(url) {
  return isEnterpriseDirectUrl(url) || isEnterprisePortalUrl(url);
}

function isAipassUrl(url) {
  return typeof url === "string" && /^https:\/\/de\.aipass\.net(\/|$)/i.test(url.trim());
}

function isAipassThreadUrl(url) {
  if (typeof url !== "string") return false;
  const u = url.trim();
  return /^https:\/\/de\.aipass\.net\/chat\/[a-z0-9_-]+/i.test(u) && !/[?&]temporary-chat=true\b/i.test(u);
}

async function cdpClickPoint(cdp, x, y) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
}

async function cdpPressEscape(cdp) {
  await cdp.send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  }).catch(() => {});
  await cdp.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  }).catch(() => {});
}

function buildEnterpriseStateJs() {
  return `(() => {
    const href = location.href || "";
    const onEnterpriseHost = /^https:\\/\\/vertexaisearch\\.cloud\\.google\\//i.test(href);
    const isPortalRedirect = /^https:\\/\\/de\\.aipass\\.net\\/ge\\/open(?:[/?#]|$)/i.test(href);
    const isAipassSignIn = /^https:\\/\\/de\\.aipass\\.net\\/sign-in/i.test(href);
    const isAuthWall =
      isAipassSignIn ||
      (!isPortalRedirect && (
        /^https:\\/\\/(accounts|auth\\.cloud)\\.google(?:\\.com)?(?:[/?#]|$)/i.test(href) ||
        /\\/signin|\\/select-session|\\/ServiceLogin/i.test(href)
      ));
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
      isAipassSignIn,
      isPortalRedirect,
      onEnterpriseHost,
      hasComposer: onEnterpriseHost && boxes.length > 0,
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
    const BT = String.fromCharCode(96);
    const SKIP_TAGS = new Set(["style", "script", "noscript", "button", "md-icon", "md-icon-button", "svg"]);
    const MATH_SEL = '[data-math], [data-latex], [data-tex], .math-inline, .math-block, .katex-display, .katex, mjx-container, math';
    const MATH_SKIP_SEL = '.katex-html, .katex-mathml, mjx-assistive-mml';
    const stripZw = (s) => String(s || "").replace(/[\\u200b\\ufeff]/g, "");
    const getChildren = (el) => { const out = []; if (el.shadowRoot) out.push(...el.shadowRoot.childNodes); out.push(...el.childNodes); return out; };
    const queryOne = (el, sel) => { return (el.shadowRoot && el.shadowRoot.querySelector(sel)) || (el.querySelector && el.querySelector(sel)) || null; };
    const cleanInline = (s) => stripZw(s).replace(/\\r\\n?/g, "\\n").replace(/[ \\t]+\\n/g, "\\n").replace(/\\n[ \\t]+/g, "\\n").replace(/[ \\t]{2,}/g, " ").replace(/\\n{3,}/g, "\\n\\n").trim();
    const wrapInline = (open, close, s) => {
      if (!s || !s.trim()) return s || "";
      const m = s.match(/^(\\s*)([\\s\\S]*?)(\\s*)$/);
      if (!m[2].includes("\\n")) return m[1] + open + m[2] + close + m[3];
      return m[1] + m[2].split("\\n").map((ln) => {
        const lm = ln.match(/^([ \\t]*)([\\s\\S]*?)([ \\t]*)$/);
        return lm[2] ? lm[1] + open + lm[2] + close + lm[3] : ln;
      }).join("\\n") + m[3];
    };
    const isBlockMath = (el) => {
      const t = el.tagName.toLowerCase();
      if (t === "div" || el.getAttribute("display") === "block") return true;
      const cls = typeof el.className === "string" ? el.className : "";
      if (/\\b(math-block|katex-display)\\b/.test(cls)) return true;
      return Boolean(queryOne(el, '.katex-display, math[display="block"]'));
    };
    const extractMath = (el) => {
      let tex = el.getAttribute("data-math") || el.getAttribute("data-latex") || el.getAttribute("data-tex") || "";
      if (!tex) {
        const ann = queryOne(el, 'annotation[encoding="application/x-tex"], annotation, script[type^="math/tex"]');
        if (ann) tex = ann.textContent || "";
      }
      tex = stripZw(tex).replace(/\\r\\n?/g, "\\n").trim();
      if (!tex) {
        const clone = el.cloneNode(true);
        if (clone.querySelectorAll) clone.querySelectorAll(".katex-mathml, mjx-assistive-mml").forEach((n) => n.remove());
        return stripZw(clone.textContent || "").replace(/\\s+/g, " ").trim();
      }
      return (isBlockMath(el) || tex.includes("\\n")) ? ("\\n$$\\n" + tex + "\\n$$\\n\\n") : ("$" + tex + "$");
    };
    const renderCodeBlock = (node) => {
      const pre = node.tagName.toLowerCase() === "pre" ? node : queryOne(node, "pre");
      if (!pre) return "";
      const code = queryOne(pre, "code");
      const cls = (code && typeof code.className === "string" ? code.className : "") || "";
      const lang = (cls.match(/language-([\\w+#.-]+)/i) || [])[1] || "";
      const body = stripZw(code ? code.textContent : pre.textContent || "").replace(/\\r\\n?/g, "\\n").replace(/\\n+$/, "");
      if (!body.trim()) return "";
      const fence = BT.repeat(body.includes(BT.repeat(3)) ? 4 : 3);
      return fence + lang + "\\n" + body + "\\n" + fence;
    };
    const renderInline = (node) => {
      if (!node) return "";
      if (node.nodeType === 3) {
        const raw = stripZw(node.textContent || "");
        const ws = (node.parentElement && window.getComputedStyle) ? (window.getComputedStyle(node.parentElement).whiteSpace || "") : "";
        return /^(pre|pre-wrap|pre-line|break-spaces)$/i.test(ws) ? raw.replace(/\\r\\n?/g, "\\n").replace(/[ \\t]+/g, " ") : raw.replace(/[\\t\\r\\n ]+/g, " ");
      }
      if (node.nodeType !== 1) return "";
      const tag = node.tagName.toLowerCase();
      if (SKIP_TAGS.has(tag)) return "";
      if (node.matches && node.matches(MATH_SKIP_SEL)) return "";
      if (tag === "br") return "\\n";
      if (node.matches && node.matches(MATH_SEL)) return extractMath(node).trim();
      if (tag === "code") {
        const raw = stripZw(node.textContent || "").replace(/\\r\\n?/g, " ").replace(/\\n/g, " ");
        if (!raw) return "";
        const ticks = raw.includes(BT) ? BT + BT : BT;
        const pad = raw.startsWith(BT) || raw.endsWith(BT) ? " " : "";
        return ticks + pad + raw + pad + ticks;
      }
      let out = "";
      for (const ch of getChildren(node)) out += renderInline(ch);
      if (tag === "strong" || tag === "b") return wrapInline("**", "**", out);
      if (tag === "em" || tag === "i") return wrapInline("*", "*", out);
      if (tag === "del" || tag === "s" || tag === "strike") return wrapInline("~~", "~~", out);
      if (tag === "u") return wrapInline("<u>", "</u>", out);
      if (tag === "sup") return wrapInline("<sup>", "</sup>", out);
      if (tag === "sub") return wrapInline("<sub>", "</sub>", out);
      if (tag === "a") {
        const href = (node.getAttribute("href") || "").trim();
        const label = cleanInline(out);
        return href ? (label ? "[" + label + "](" + href + ")" : href) : out;
      }
      return out;
    };
    const renderTable = (tableEl) => {
      const root = tableEl.shadowRoot || tableEl;
      const rows = Array.from(root.querySelectorAll("tr")).filter((tr) => tr.closest("table") === tableEl || !tr.closest("table"));
      const matrix = [];
      let aligns = null;
      for (const row of rows) {
        const cells = Array.from(row.children).filter((c) => /^(th|td)$/i.test(c.tagName));
        if (!cells.length) continue;
        if (!matrix.length) {
          aligns = cells.map((c) => {
            const al = ((c.style && c.style.textAlign) || c.getAttribute("align") || "").toLowerCase();
            if (al === "center") return ":---:";
            if (al === "right" || al === "end") return "---:";
            if (al === "left" || al === "start") return ":---";
            return "---";
          });
        }
        matrix.push(cells.map((c) => cleanInline(renderInline(c)).replace(/\\n+/g, " ").replace(/\\|/g, "\\\\|")));
      }
      if (!matrix.length) return "";
      const cols = Math.max(...matrix.map((r) => r.length));
      const pad = (r) => { const a = r.slice(); while (a.length < cols) a.push(""); return "| " + a.join(" | ") + " |"; };
      const sep = Array.from({ length: cols }, (_, i) => (aligns && aligns[i]) || "---");
      return [pad(matrix[0]), "| " + sep.join(" | ") + " |", ...matrix.slice(1).map(pad)].join("\\n");
    };
    const renderList = (listEl, baseIndent) => {
      const isOl = listEl.tagName.toLowerCase() === "ol";
      const startAttr = parseInt(listEl.getAttribute("start") || "1", 10);
      let num = Number.isFinite(startAttr) ? startAttr : 1;
      const items = getChildren(listEl).filter((c) => c.nodeType === 1 && c.tagName.toLowerCase() === "li");
      const lines = [];
      for (const li of items) {
        const valAttr = parseInt(li.getAttribute("value") || "", 10);
        if (isOl && Number.isFinite(valAttr)) num = valAttr;
        const marker = isOl ? (num++ + ". ") : "- ";
        const contIndent = baseIndent + " ".repeat(marker.length);
        const segs = [];
        let buf = "";
        const flush = () => { const t = cleanInline(buf); if (t) segs.push({ kind: "text", val: t }); buf = ""; };
        const visit = (parent) => {
          for (const ch of getChildren(parent)) {
            if (ch.nodeType === 1) {
              const t = ch.tagName.toLowerCase();
              if (SKIP_TAGS.has(t) || (ch.matches && ch.matches(MATH_SKIP_SEL))) continue;
              if (t === "ul" || t === "ol") { flush(); const sub = renderList(ch, contIndent); if (sub) segs.push({ kind: "raw", val: sub }); continue; }
              if (t === "pre") { flush(); const cm = renderCodeBlock(ch); if (cm) segs.push({ kind: "text", val: cm }); continue; }
              if (t === "table") { flush(); const tm = renderTable(ch); if (tm) segs.push({ kind: "text", val: tm }); continue; }
              if (t === "blockquote") { flush(); const bm = toMd(ch).trim(); if (bm) segs.push({ kind: "text", val: bm }); continue; }
              if (t === "p" || t === "div" || /^h[1-6]$/.test(t)) {
                if (queryOne(ch, "ul, ol, pre, table, blockquote")) { flush(); visit(ch); }
                else { flush(); const pt = cleanInline(renderInline(ch)); if (pt) segs.push({ kind: "text", val: /^h[1-6]$/.test(t) ? ("**" + pt + "**") : pt }); }
                continue;
              }
            }
            buf += renderInline(ch);
          }
        };
        visit(li);
        flush();
        let placed = false;
        for (const seg of segs) {
          if (seg.kind === "raw") {
            if (!placed) { lines.push(baseIndent + marker.trimEnd()); placed = true; }
            lines.push(seg.val);
          } else {
            for (const sl of seg.val.split("\\n")) {
              if (!placed) { lines.push(baseIndent + marker + sl); placed = true; }
              else { lines.push(sl ? (contIndent + sl) : ""); }
            }
          }
        }
      }
      return lines.join("\\n");
    };
    function toMd(node) {
      if (!node) return "";
      if (node.nodeType === 3) {
        const raw = stripZw(node.textContent || "");
        const ws = (node.parentElement && window.getComputedStyle) ? (window.getComputedStyle(node.parentElement).whiteSpace || "") : "";
        return /^(pre|pre-wrap|pre-line|break-spaces)$/i.test(ws) ? raw.replace(/\\r\\n?/g, "\\n").replace(/[ \\t]+/g, " ") : raw.replace(/[\\t\\r\\n ]+/g, " ");
      }
      if (node.nodeType !== 1) return "";
      const tag = node.tagName.toLowerCase();
      if (SKIP_TAGS.has(tag)) return "";
      if (node.matches && node.matches(MATH_SKIP_SEL)) return "";
      if (tag === "br") return "\\n";
      if (tag === "hr") return "\\n---\\n\\n";
      if (node.matches && node.matches(MATH_SEL)) return extractMath(node);
      if (tag === "pre") { const cm = renderCodeBlock(node); return cm ? ("\\n" + cm + "\\n\\n") : ""; }
      if (tag === "table") { const tm = renderTable(node); return tm ? ("\\n" + tm + "\\n\\n") : ""; }
      if (tag === "ul" || tag === "ol") { const lm = renderList(node, ""); return lm ? ("\\n" + lm + "\\n\\n") : ""; }
      if (/^h[1-6]$/.test(tag)) { const ht = cleanInline(renderInline(node)).replace(/\\n+/g, " "); return ht ? ("\\n" + "#".repeat(Number(tag[1])) + " " + ht + "\\n\\n") : ""; }
      if (tag === "blockquote") {
        let inner = "";
        for (const ch of getChildren(node)) inner += toMd(ch);
        const s = inner.replace(/\\n{3,}/g, "\\n\\n").trim();
        return s ? ("\\n" + s.split("\\n").map((ln) => (ln ? "> " + ln : ">")).join("\\n") + "\\n\\n") : "";
      }
      if (tag === "p") {
        if (!queryOne(node, "pre, table, ul, ol, blockquote")) {
          const s = cleanInline(renderInline(node));
          return s ? (s + "\\n\\n") : "";
        }
      }
      if (tag === "code" || tag === "strong" || tag === "b" || tag === "em" || tag === "i" || tag === "del" || tag === "s" || tag === "strike" || tag === "u" || tag === "sup" || tag === "sub" || tag === "a") {
        return renderInline(node);
      }
      let inner = "";
      for (const ch of getChildren(node)) inner += toMd(ch);
      if (tag === "div" || tag === "section" || tag === "article") {
        const s = inner.trim();
        return s ? (s + "\\n\\n") : "";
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
          || /(model|โมเดล|เลือกโมเดล|เลือกรุ่น|รุ่น)/i.test(aria);
      });
      const ariaScore = (el) => {
        const a = (el.getAttribute && el.getAttribute("aria-label")) || "";
        return /(เลือกรุ่น|เลือกโมเดล|select model|choose model)/i.test(a) ? 0 : 1;
      };
      btns.sort((a, b) => {
        const sa = ariaScore(a), sb = ariaScore(b);
        if (sa !== sb) return sa - sb;
        const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
        if (Math.abs(rb.top - ra.top) > 30) return rb.top - ra.top;
        return (ra.width * ra.height) - (rb.width * rb.height);
      });
      const trigger = btns[0];
      if (!trigger) return { ok: false };
      const curText = cleanText(trigger.innerText || trigger.textContent || "");
      const innerBtn = (trigger.shadowRoot && trigger.shadowRoot.querySelector('button, [role="button"], a')) || trigger;
      innerBtn.scrollIntoView && innerBtn.scrollIntoView({ block: "center", inline: "center" });
      const rect = innerBtn.getBoundingClientRect();
      return {
        ok: true,
        current: curText,
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
      };
    })()`;

    const opened = await cdp.evalJs(findTriggerJs, 8_000).catch(() => null);
    if (!opened?.ok) return result;
    result.currentModel = opened.current || null;
    if (opened.x > 0 && opened.y > 0) {
      await cdpClickPoint(cdp, opened.x, opened.y);
      await sleep(600);
    }

    const clickTriggerFallbackJs = `(() => {
      function deepAll(root, pred, out = []) {
        if (!root || !root.querySelectorAll) return out;
        for (const el of root.querySelectorAll("*")) {
          if (pred(el)) out.push(el);
          if (el.shadowRoot) deepAll(el.shadowRoot, pred, out);
        }
        return out;
      }
      const hasMenu = deepAll(document, (el) => {
        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
        if (!r || r.width < 30 || r.height < 18) return false;
        const tag = (el.tagName || "").toUpperCase();
        const role = (el.getAttribute && el.getAttribute("role")) || "";
        return tag === "MD-MENU-ITEM" || tag === "MAT-OPTION" || role === "menuitem" || role === "menuitemradio" || role === "option";
      }).length > 0;
      if (hasMenu) return { alreadyOpen: true };
      const btn = deepAll(document, (el) => {
        const a = (el.getAttribute && el.getAttribute("aria-label")) || "";
        return /(เลือกรุ่น|เลือกโมเดล|select model|choose model)/i.test(a);
      })[0];
      if (!btn) return { clicked: false };
      const inner = (btn.shadowRoot && btn.shadowRoot.querySelector('button, [role="button"]')) || btn;
      inner.focus && inner.focus();
      inner.click();
      return { clicked: true };
    })()`;
    const fb = await cdp.evalJs(clickTriggerFallbackJs, 5_000).catch(() => null);
    if (fb?.clicked) await sleep(550);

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
      let pickedExact = false;
      let activeLabel = null;
      for (const el of items) {
        const raw = (el.innerText || el.textContent || "").trim();
        const lines = raw.split(/\\n+/).map((x) => cleanText(x)).filter(Boolean);
        const label = (lines[0] || "").slice(0, 60);
        const description = (lines.slice(1).join(" ") || "").slice(0, 120);
        if (!label || seen.has(label.toLowerCase())) continue;
        seen.add(label.toLowerCase());
        models.push({ label, description });
        if (!activeLabel) {
          const isSel =
            el.selected === true ||
            el.getAttribute?.("selected") !== null ||
            el.getAttribute?.("aria-selected") === "true" ||
            el.getAttribute?.("aria-checked") === "true";
          if (isSel) activeLabel = label;
        }
        if (target && !pickedExact) {
          const low = label.toLowerCase();
          if (low === target) {
            pickedEl = el;
            pickedLabel = label;
            pickedExact = true;
          } else if (!pickedEl && (low.includes(target) || target.includes(low))) {
            pickedEl = el;
            pickedLabel = label;
          }
        }
      }
      if (pickedEl) {
        const innerOpt = (pickedEl.shadowRoot && pickedEl.shadowRoot.querySelector('li, button, [role="menuitem"], [tabindex]')) || pickedEl;
        innerOpt.scrollIntoView && innerOpt.scrollIntoView({ block: "center" });
        const pr = innerOpt.getBoundingClientRect();
        return {
          models,
          activeLabel,
          picked: pickedLabel,
          pickX: Math.round(pr.left + pr.width / 2),
          pickY: Math.round(pr.top + pr.height / 2),
        };
      }
      return { models, activeLabel, picked: null };
    })()`;

    const menuRes = await cdp.evalJs(readAndPickJs, 8_000).catch(() => null);
    if (Array.isArray(menuRes?.models) && menuRes.models.length > 0) {
      result.availableModels = menuRes.models;
    }
    if (!result.currentModel && menuRes?.activeLabel) {
      result.currentModel = menuRes.activeLabel;
    }
    if (menuRes?.picked) {
      if (menuRes.pickX > 0 && menuRes.pickY > 0) {
        await cdpClickPoint(cdp, menuRes.pickX, menuRes.pickY);
      } else {
        await cdp.evalJs(`(() => {
          const t = ${JSON.stringify(menuRes.picked.toLowerCase())};
          function deepAll(r, o = []) { for (const e of r.querySelectorAll("*")) { o.push(e); if (e.shadowRoot) deepAll(e.shadowRoot, o); } return o; }
          const hit = deepAll(document).find((e) => e.tagName === "MD-MENU-ITEM" && (e.innerText || "").trim().toLowerCase().startsWith(t));
          hit?.click?.();
        })()`, 4_000).catch(() => {});
      }
      result.currentModel = menuRes.picked;
      emit?.("model", `Selected Enterprise model "${menuRes.picked}"`);
      await sleep(350);
    } else {
      await cdpPressEscape(cdp);
      await cdp.evalJs(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }))`, 3_000).catch(() => {});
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

function mergeEnterpriseSessionParam(resumeUrl, freshUrl) {
  try {
    const target = new URL(resumeUrl);
    const fresh = new URL(freshUrl);
    const freshIdx = fresh.searchParams.get("csesidx");
    if (freshIdx) {
      target.searchParams.set("csesidx", freshIdx);
    }
    return target.toString();
  } catch {
    return resumeUrl;
  }
}

async function waitForEnterpriseReady(
  cdp,
  { timeoutMs = 40_000, portalUrl = null, resumeUrl = null, startedOnPortal = false, signal = null, emit = null }
) {
  let deadline = Date.now() + timeoutMs;
  let state = null;
  let retriedViaPortal = false;
  let navigatedBackToResume = false;
  let navigatedBackAt = 0;
  let authWallSince = 0;
  let aipassSignInHits = 0;
  const resumeCidMatch = typeof resumeUrl === "string" ? resumeUrl.match(/\/cid\/([a-z0-9-]+)/i) : null;
  const resumeSessionMatch = typeof resumeUrl === "string" ? resumeUrl.match(/\/session\/([a-z0-9-]+)/i) : null;
  const expectedCidSeg = resumeCidMatch ? `/cid/${resumeCidMatch[1].toLowerCase()}` : null;
  const expectedSessionSeg = resumeSessionMatch ? `/session/${resumeSessionMatch[1].toLowerCase()}` : null;

  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("Task cancelled");
    if (!cdp.isOpen()) {
      return {
        ok: false,
        needsAuth: false,
        disconnected: true,
        state,
        error: "Browser CDP connection closed while waiting for Gemini Enterprise.",
      };
    }
    state = await cdp.evalJs(buildEnterpriseStateJs(), 8_000).catch(() => null);
    if (!state && !cdp.isOpen()) {
      return {
        ok: false,
        needsAuth: false,
        disconnected: true,
        state,
        error: "Browser CDP connection closed while waiting for Gemini Enterprise.",
      };
    }
    if (state?.isAipassSignIn) {
      aipassSignInHits += 1;
      if (aipassSignInHits >= 2) {
        return {
          ok: false,
          needsAuth: true,
          state,
          error: `Sign-in required on AiPASS (${state.url}). Run Takeover Login to sign in.`,
        };
      }
    } else {
      aipassSignInHits = 0;
    }

    if (state?.isAuthWall && !state.isAipassSignIn) {
      if (!authWallSince) authWallSince = Date.now();
      const authGraceMs = startedOnPortal && !retriedViaPortal ? 12_000 : 3_500;
      if (Date.now() - authWallSince >= authGraceMs) {
        if (portalUrl && !retriedViaPortal) {
          retriedViaPortal = true;
          authWallSince = 0;
          deadline = Math.max(deadline, Date.now() + 30_000);
          emit?.("auth", `Enterprise hit auth wall; refreshing SSO via ${portalUrl}`);
          await cdp.send("Page.navigate", { url: portalUrl }, 15_000).catch(() => {});
          await sleep(1800);
          continue;
        }
        return {
          ok: false,
          needsAuth: true,
          state,
          error: `Sign-in required on Gemini Enterprise (${state.url}). Run Takeover Login first.`,
        };
      }
    } else {
      authWallSince = 0;
    }

    if (state?.hasComposer) {
      if (retriedViaPortal && resumeUrl && isEnterpriseDirectUrl(resumeUrl) && !navigatedBackToResume) {
        navigatedBackToResume = true;
        navigatedBackAt = Date.now();
        deadline = Math.max(deadline, navigatedBackAt + 20_000);
        const resumeTarget = mergeEnterpriseSessionParam(resumeUrl, state.url || "");
        emit?.("resume", "SSO refreshed via AiPASS; returning to Enterprise thread");
        await cdp.send("Page.navigate", { url: resumeTarget }, 15_000).catch(() => {});
        await sleep(1500);
        continue;
      }
      if (navigatedBackToResume && expectedCidSeg) {
        const curLower = String(state.url || "").toLowerCase();
        const cidReady = curLower.includes(expectedCidSeg);
        const sessionReady = !expectedSessionSeg || curLower.includes(expectedSessionSeg);
        if (!cidReady || !sessionReady) {
          if (Date.now() - navigatedBackAt < 15_000) {
            await sleep(600);
            continue;
          }
          emit?.("resume_warn", `Enterprise resume URL did not settle on expected thread within 15s (url=${state.url || "unknown"})`);
        }
      }
      return { ok: true, needsAuth: false, state };
    }
    await sleep(700);
  }

  return {
    ok: false,
    needsAuth: authWallSince > 0 || aipassSignInHits > 0,
    state,
    error: `Gemini Enterprise composer did not load (${state?.url || portalUrl || DEFAULT_ENTERPRISE_URL}).`,
  };
}

async function checkEnterpriseStatus({ profileDir, startUrl = "", headless = true, timeoutMs = 35_000 }) {
  const portalUrl = isEnterprisePortalUrl(startUrl) ? startUrl.trim() : null;
  const targetUrl = isEnterpriseUrl(startUrl) ? startUrl.trim() : DEFAULT_ENTERPRISE_URL;
  const browser = await launchProfileBrowser({
    profileDir,
    headless,
    url: targetUrl,
  });
  try {
    const ready = await waitForEnterpriseReady(browser.cdp, {
      timeoutMs: Math.max(timeoutMs, portalUrl ? 40_000 : timeoutMs),
      portalUrl,
      startedOnPortal: Boolean(portalUrl && targetUrl === portalUrl),
    });
    if (!ready.ok) {
      return {
        ok: false,
        needsAuth: Boolean(ready.needsAuth),
        error: ready.error,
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
  const portalUrl = isEnterprisePortalUrl(configuredStartUrl) ? configuredStartUrl.trim() : null;
  const resumeUrl = isEnterpriseDirectUrl(resumeTabUrl) ? resumeTabUrl.trim() : null;
  const startUrl = resumeUrl
    ? resumeUrl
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
    const ready = await waitForEnterpriseReady(browser.cdp, {
      timeoutMs: 50_000,
      portalUrl,
      resumeUrl,
      startedOnPortal: Boolean(portalUrl && startUrl === portalUrl),
      signal,
      emit,
    });
    if (!ready.ok) {
      return {
        outcome: ready.needsAuth ? "needs_auth" : "failed",
        tabUrl: ready.state?.url || startUrl,
        browserBin: browser.browserBin || null,
        isHeadlessShell: Boolean(browser.isHeadlessShell),
        error: ready.error,
      };
    }
    const state = ready.state;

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
    let stabilized = false;
    let cdpDisconnected = false;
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
      if (!browser.cdp.isOpen()) {
        cdpDisconnected = true;
        break;
      }
      const st = await browser.cdp.evalJs(buildEnterpriseStateJs(), 10_000).catch(() => null);
      if (!st && !browser.cdp.isOpen()) {
        cdpDisconnected = true;
        break;
      }
      if (st) {
        if (st.url) lastTabUrl = st.url;
        if (st.isGen || st.count > before.count || st.lastHash !== before.lastHash) {
          seenNew = true;
        }
        if (seenNew && !st.isGen && st.lastLen > 0) {
          const sig = `${st.count}:${st.lastLen}:${st.lastHash}`;
          if (sig === prevSig) {
            stableCount += 1;
            if (stableCount >= 2) {
              stabilized = true;
              break;
            }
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

    if (cdpDisconnected) {
      return {
        outcome: "failed",
        tabUrl: lastTabUrl,
        browserBin: browser.browserBin || null,
        isHeadlessShell: Boolean(browser.isHeadlessShell),
        availableModels: modelInfo.availableModels,
        currentModel: modelInfo.currentModel,
        error: "Browser CDP connection closed while waiting for Gemini Enterprise response.",
      };
    }

    const extracted = await browser.cdp.evalJs(buildEnterpriseExtractJs(), 15_000).catch(() => null);
    if (!extracted && !browser.cdp.isOpen()) {
      return {
        outcome: "failed",
        tabUrl: lastTabUrl,
        browserBin: browser.browserBin || null,
        isHeadlessShell: Boolean(browser.isHeadlessShell),
        availableModels: modelInfo.availableModels,
        currentModel: modelInfo.currentModel,
        error: "Browser CDP connection closed while extracting Gemini Enterprise response.",
      };
    }
    if (extracted?.url) lastTabUrl = extracted.url;
    const answer = String(extracted?.text || "").trim();

    if (Date.now() >= deadline && (!seenNew || !stabilized || !answer)) {
      return {
        outcome: "timeout",
        tabUrl: lastTabUrl,
        browserBin: browser.browserBin || null,
        isHeadlessShell: Boolean(browser.isHeadlessShell),
        availableModels: modelInfo.availableModels,
        currentModel: modelInfo.currentModel,
        error: !seenNew
          ? `Timed out after ${timeoutSec}s waiting for a new Gemini Enterprise response.`
          : `Timed out after ${timeoutSec}s before Gemini Enterprise finished streaming.`,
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

// ── AiPASS (de.aipass.net) Multi-Model Chat Adapter ──────────────────────────

function parseAipassQuota(payload) {
  const cs = payload?.creditStatus;
  const c = cs?.credits;
  if (!c) return null;
  const toFiniteNum = (v) => (v == null || v === "" || typeof v === "boolean" ? NaN : Number(v));
  const decimals =
    Number.isInteger(cs?.creditsDecimals) && cs.creditsDecimals >= 0 && cs.creditsDecimals <= 18
      ? cs.creditsDecimals
      : 6;
  const scale = 10 ** decimals;
  const limitRaw = toFiniteNum(c.limit);
  const usedRaw = toFiniteNum(c.used);
  const availRaw = toFiniteNum(c.available);
  if (!Number.isFinite(limitRaw) || limitRaw <= 0) return null;
  if (!Number.isFinite(usedRaw) && !Number.isFinite(availRaw)) return null;
  const limit = Math.round(limitRaw / scale);
  const used = Number.isFinite(usedRaw)
    ? Math.max(0, Math.round(usedRaw / scale))
    : Math.max(0, limit - Math.round(availRaw / scale));
  const available = Number.isFinite(availRaw)
    ? Math.max(0, Math.round(availRaw / scale))
    : Math.max(0, limit - used);
  const rawRatio = Number.isFinite(usedRaw)
    ? usedRaw / limitRaw
    : (limitRaw - availRaw) / limitRaw;
  const pct = Number.isFinite(rawRatio)
    ? Math.max(0, Math.min(100, Math.round(rawRatio * 100)))
    : 0;
  const resetAt = typeof cs?.periodEndsAt === "string" && cs.periodEndsAt ? cs.periodEndsAt : null;
  return {
    currentUsedPct: pct,
    weeklyUsedPct: null,
    currentResetAt: resetAt,
    currentResetText: `คงเหลือ ${available.toLocaleString("en-US")} / ${limit.toLocaleString("en-US")} เครดิต`,
    weeklyResetAt: null,
    weeklyResetText: null,
    creditsLimit: limit,
    creditsUsed: used,
    creditsAvailable: available,
  };
}

async function readAipassQuotaAndSession(cdp) {
  try {
    const res = await cdp.send(
      "Runtime.evaluate",
      {
        awaitPromise: true,
        returnByValue: true,
        expression: `(async () => {
          let quota = null;
          let email = null;
          try {
            const qr = await fetch("/loaders/get-usage-quota", { credentials: "include" });
            if (qr.ok) quota = await qr.json();
          } catch {}
          try {
            const sr = await fetch("/api/v1/auth/get-session", { credentials: "include" });
            if (sr.ok) {
              const sj = await sr.json();
              if (typeof sj?.user?.email === "string" && sj.user.email.trim()) {
                email = sj.user.email.trim().toLowerCase();
              }
            }
          } catch {}
          return { quota, email };
        })()`,
      },
      10_000
    );
    const val = res?.result?.value || {};
    return {
      quota: parseAipassQuota(val.quota),
      email: val.email || null,
    };
  } catch {
    return { quota: null, email: null };
  }
}

function buildAipassStateJs() {
  return `(() => {
    const href = location.href || "";
    const isAuthWall =
      /^https:\\/\\/de\\.aipass\\.net\\/sign-in/i.test(href) ||
      /^https:\\/\\/(accounts|auth\\.cloud)\\.google(?:\\.com)?(?:[/?#]|$)/i.test(href);
    const onChat = /^https:\\/\\/de\\.aipass\\.net\\/chat/i.test(href);
    const box = onChat ? document.querySelector("textarea") : null;
    const stopBtn = Array.from(document.querySelectorAll("button")).find((b) => {
      const r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const label = ((b.getAttribute("aria-label") || "") + " " + (b.innerText || "")).trim();
      return /stop generating|หยุดสร้าง|หยุดตอบ/i.test(label);
    });
    const turns = Array.from(document.querySelectorAll('[data-role="assistant"]'));
    const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
    const mdBlocks = lastTurn ? Array.from(lastTurn.querySelectorAll(".markdown-content")) : [];
    const lastEl = mdBlocks.length > 0 ? mdBlocks[mdBlocks.length - 1] : lastTurn;
    const t = lastEl ? (lastEl.innerText || "").trim() : "";
    let h = 5381;
    for (let i = 0; i < t.length; i++) {
      h = ((h << 5) + h + t.charCodeAt(i)) | 0;
    }
    return {
      isAuthWall,
      onChat,
      hasComposer: Boolean(box),
      isGen: Boolean(stopBtn),
      count: turns.length,
      lastLen: t.length,
      lastHash: h,
      url: href,
    };
  })()`;
}

function buildAipassExtractJs() {
  return `(() => {
    const BT = String.fromCharCode(96);
    const SKIP_TAGS = new Set(["style", "script", "noscript", "button", "svg"]);
    const MATH_SEL = '[data-math], [data-latex], [data-tex], .math-inline, .math-block, .katex-display, .katex, mjx-container, math';
    const MATH_SKIP_SEL = '.katex-html, .katex-mathml, mjx-assistive-mml';
    const stripZw = (s) => String(s || "").replace(/[\\u200b\\ufeff]/g, "");
    const getChildren = (el) => { return Array.from(el.childNodes); };
    const queryOne = (el, sel) => { return (el.querySelector && el.querySelector(sel)) || null; };
    const cleanInline = (s) => stripZw(s).replace(/\\r\\n?/g, "\\n").replace(/[ \\t]+\\n/g, "\\n").replace(/\\n[ \\t]+/g, "\\n").replace(/[ \\t]{2,}/g, " ").replace(/\\n{3,}/g, "\\n\\n").trim();
    const wrapInline = (open, close, s) => {
      if (!s || !s.trim()) return s || "";
      const m = s.match(/^(\\s*)([\\s\\S]*?)(\\s*)$/);
      if (!m[2].includes("\\n")) return m[1] + open + m[2] + close + m[3];
      return m[1] + m[2].split("\\n").map((ln) => {
        const lm = ln.match(/^([ \\t]*)([\\s\\S]*?)([ \\t]*)$/);
        return lm[2] ? lm[1] + open + lm[2] + close + lm[3] : ln;
      }).join("\\n") + m[3];
    };
    const isBlockMath = (el) => {
      const t = el.tagName.toLowerCase();
      if (t === "div" || el.getAttribute("display") === "block") return true;
      const cls = typeof el.className === "string" ? el.className : "";
      if (/\\b(math-block|katex-display)\\b/.test(cls)) return true;
      return Boolean(queryOne(el, '.katex-display, math[display="block"]'));
    };
    const extractMath = (el) => {
      let tex = el.getAttribute("data-math") || el.getAttribute("data-latex") || el.getAttribute("data-tex") || "";
      if (!tex) {
        const ann = queryOne(el, 'annotation[encoding="application/x-tex"], annotation, script[type^="math/tex"]');
        if (ann) tex = ann.textContent || "";
      }
      tex = stripZw(tex).replace(/\\r\\n?/g, "\\n").trim();
      if (!tex) {
        const clone = el.cloneNode(true);
        if (clone.querySelectorAll) clone.querySelectorAll(".katex-mathml, mjx-assistive-mml").forEach((n) => n.remove());
        return stripZw(clone.textContent || "").replace(/\\s+/g, " ").trim();
      }
      return (isBlockMath(el) || tex.includes("\\n")) ? ("\\n$$\\n" + tex + "\\n$$\\n\\n") : ("$" + tex + "$");
    };
    const renderCodeBlock = (node) => {
      const pre = node.tagName.toLowerCase() === "pre" ? node : queryOne(node, "pre");
      if (!pre) return "";
      const code = queryOne(pre, "code");
      const cls = (code && typeof code.className === "string" ? code.className : "") || "";
      const lang = (cls.match(/language-([\\w+#.-]+)/i) || [])[1] || "";
      const body = stripZw(code ? code.textContent : pre.textContent || "").replace(/\\r\\n?/g, "\\n").replace(/\\n+$/, "");
      if (!body.trim()) return "";
      const fence = BT.repeat(body.includes(BT.repeat(3)) ? 4 : 3);
      return fence + lang + "\\n" + body + "\\n" + fence;
    };
    const renderInline = (node) => {
      if (!node) return "";
      if (node.nodeType === 3) {
        const raw = stripZw(node.textContent || "");
        const ws = (node.parentElement && window.getComputedStyle) ? (window.getComputedStyle(node.parentElement).whiteSpace || "") : "";
        return /^(pre|pre-wrap|pre-line|break-spaces)$/i.test(ws) ? raw.replace(/\\r\\n?/g, "\\n").replace(/[ \\t]+/g, " ") : raw.replace(/[\\t\\r\\n ]+/g, " ");
      }
      if (node.nodeType !== 1) return "";
      const tag = node.tagName.toLowerCase();
      if (SKIP_TAGS.has(tag)) return "";
      if (node.matches && node.matches(MATH_SKIP_SEL)) return "";
      if (tag === "br") return "\\n";
      if (node.matches && node.matches(MATH_SEL)) return extractMath(node).trim();
      if (tag === "code") {
        const raw = stripZw(node.textContent || "").replace(/\\r\\n?/g, " ").replace(/\\n/g, " ");
        if (!raw) return "";
        const ticks = raw.includes(BT) ? BT + BT : BT;
        const pad = raw.startsWith(BT) || raw.endsWith(BT) ? " " : "";
        return ticks + pad + raw + pad + ticks;
      }
      let out = "";
      for (const ch of getChildren(node)) out += renderInline(ch);
      if (tag === "strong" || tag === "b") return wrapInline("**", "**", out);
      if (tag === "em" || tag === "i") return wrapInline("*", "*", out);
      if (tag === "del" || tag === "s" || tag === "strike") return wrapInline("~~", "~~", out);
      if (tag === "u") return wrapInline("<u>", "</u>", out);
      if (tag === "sup") return wrapInline("<sup>", "</sup>", out);
      if (tag === "sub") return wrapInline("<sub>", "</sub>", out);
      if (tag === "a") {
        const href = (node.getAttribute("href") || "").trim();
        const label = cleanInline(out);
        return href ? (label ? "[" + label + "](" + href + ")" : href) : out;
      }
      return out;
    };
    const renderTable = (tableEl) => {
      const root = tableEl;
      const rows = Array.from(root.querySelectorAll("tr")).filter((tr) => tr.closest("table") === tableEl || !tr.closest("table"));
      const matrix = [];
      let aligns = null;
      for (const row of rows) {
        const cells = Array.from(row.children).filter((c) => /^(th|td)$/i.test(c.tagName));
        if (!cells.length) continue;
        if (!matrix.length) {
          aligns = cells.map((c) => {
            const al = ((c.style && c.style.textAlign) || c.getAttribute("align") || "").toLowerCase();
            if (al === "center") return ":---:";
            if (al === "right" || al === "end") return "---:";
            if (al === "left" || al === "start") return ":---";
            return "---";
          });
        }
        matrix.push(cells.map((c) => cleanInline(renderInline(c)).replace(/\\n+/g, " ").replace(/\\|/g, "\\\\|")));
      }
      if (!matrix.length) return "";
      const cols = Math.max(...matrix.map((r) => r.length));
      const pad = (r) => { const a = r.slice(); while (a.length < cols) a.push(""); return "| " + a.join(" | ") + " |"; };
      const sep = Array.from({ length: cols }, (_, i) => (aligns && aligns[i]) || "---");
      return [pad(matrix[0]), "| " + sep.join(" | ") + " |", ...matrix.slice(1).map(pad)].join("\\n");
    };
    const renderList = (listEl, baseIndent) => {
      const isOl = listEl.tagName.toLowerCase() === "ol";
      const startAttr = parseInt(listEl.getAttribute("start") || "1", 10);
      let num = Number.isFinite(startAttr) ? startAttr : 1;
      const items = getChildren(listEl).filter((c) => c.nodeType === 1 && c.tagName.toLowerCase() === "li");
      const lines = [];
      for (const li of items) {
        const valAttr = parseInt(li.getAttribute("value") || "", 10);
        if (isOl && Number.isFinite(valAttr)) num = valAttr;
        const marker = isOl ? (num++ + ". ") : "- ";
        const contIndent = baseIndent + " ".repeat(marker.length);
        const segs = [];
        let buf = "";
        const flush = () => { const t = cleanInline(buf); if (t) segs.push({ kind: "text", val: t }); buf = ""; };
        const visit = (parent) => {
          for (const ch of getChildren(parent)) {
            if (ch.nodeType === 1) {
              const t = ch.tagName.toLowerCase();
              if (SKIP_TAGS.has(t) || (ch.matches && ch.matches(MATH_SKIP_SEL))) continue;
              if (t === "ul" || t === "ol") { flush(); const sub = renderList(ch, contIndent); if (sub) segs.push({ kind: "raw", val: sub }); continue; }
              if (t === "pre") { flush(); const cm = renderCodeBlock(ch); if (cm) segs.push({ kind: "text", val: cm }); continue; }
              if (t === "table") { flush(); const tm = renderTable(ch); if (tm) segs.push({ kind: "text", val: tm }); continue; }
              if (t === "blockquote") { flush(); const bm = toMd(ch).trim(); if (bm) segs.push({ kind: "text", val: bm }); continue; }
              if (t === "p" || t === "div" || /^h[1-6]$/.test(t)) {
                if (queryOne(ch, "ul, ol, pre, table, blockquote")) { flush(); visit(ch); }
                else { flush(); const pt = cleanInline(renderInline(ch)); if (pt) segs.push({ kind: "text", val: /^h[1-6]$/.test(t) ? ("**" + pt + "**") : pt }); }
                continue;
              }
            }
            buf += renderInline(ch);
          }
        };
        visit(li);
        flush();
        let placed = false;
        for (const seg of segs) {
          if (seg.kind === "raw") {
            if (!placed) { lines.push(baseIndent + marker.trimEnd()); placed = true; }
            lines.push(seg.val);
          } else {
            for (const sl of seg.val.split("\\n")) {
              if (!placed) { lines.push(baseIndent + marker + sl); placed = true; }
              else { lines.push(sl ? (contIndent + sl) : ""); }
            }
          }
        }
      }
      return lines.join("\\n");
    };
    function toMd(node) {
      if (!node) return "";
      if (node.nodeType === 3) {
        const raw = stripZw(node.textContent || "");
        const ws = (node.parentElement && window.getComputedStyle) ? (window.getComputedStyle(node.parentElement).whiteSpace || "") : "";
        return /^(pre|pre-wrap|pre-line|break-spaces)$/i.test(ws) ? raw.replace(/\\r\\n?/g, "\\n").replace(/[ \\t]+/g, " ") : raw.replace(/[\\t\\r\\n ]+/g, " ");
      }
      if (node.nodeType !== 1) return "";
      const tag = node.tagName.toLowerCase();
      if (SKIP_TAGS.has(tag)) return "";
      if (node.matches && node.matches(MATH_SKIP_SEL)) return "";
      if (tag === "br") return "\\n";
      if (tag === "hr") return "\\n---\\n\\n";
      if (node.matches && node.matches(MATH_SEL)) return extractMath(node);
      if (tag === "pre") { const cm = renderCodeBlock(node); return cm ? ("\\n" + cm + "\\n\\n") : ""; }
      if (tag === "table") { const tm = renderTable(node); return tm ? ("\\n" + tm + "\\n\\n") : ""; }
      if (tag === "ul" || tag === "ol") { const lm = renderList(node, ""); return lm ? ("\\n" + lm + "\\n\\n") : ""; }
      if (/^h[1-6]$/.test(tag)) { const ht = cleanInline(renderInline(node)).replace(/\\n+/g, " "); return ht ? ("\\n" + "#".repeat(Number(tag[1])) + " " + ht + "\\n\\n") : ""; }
      if (tag === "blockquote") {
        let inner = "";
        for (const ch of getChildren(node)) inner += toMd(ch);
        const s = inner.replace(/\\n{3,}/g, "\\n\\n").trim();
        return s ? ("\\n" + s.split("\\n").map((ln) => (ln ? "> " + ln : ">")).join("\\n") + "\\n\\n") : "";
      }
      if (tag === "p") {
        if (!queryOne(node, "pre, table, ul, ol, blockquote")) {
          const s = cleanInline(renderInline(node));
          return s ? (s + "\\n\\n") : "";
        }
      }
      if (tag === "code" || tag === "strong" || tag === "b" || tag === "em" || tag === "i" || tag === "del" || tag === "s" || tag === "strike" || tag === "u" || tag === "sup" || tag === "sub" || tag === "a") {
        return renderInline(node);
      }
      let inner = "";
      for (const ch of getChildren(node)) inner += toMd(ch);
      if (tag === "div" || tag === "section" || tag === "article") {
        const s = inner.trim();
        return s ? (s + "\\n\\n") : "";
      }
      return inner;
    }
    const turns = Array.from(document.querySelectorAll('[data-role="assistant"]'));
    const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
    const mdBlocks = lastTurn ? Array.from(lastTurn.querySelectorAll(".markdown-content")) : [];
    const lastEl = mdBlocks.length > 0 ? mdBlocks[mdBlocks.length - 1] : lastTurn;
    const text = lastEl ? toMd(lastEl).replace(/\\n{3,}/g, "\\n\\n").trim() : "";
    return { text, count: turns.length, url: location.href };
  })()`;
}

async function discoverAndSelectAipassModel(cdp, selectedModel, emit) {
  const result = { currentModel: null, availableModels: [], matchedRequested: !selectedModel };
  const targetNorm = String(selectedModel || "").trim().toLowerCase();
  const pickTriggerHelper = `
    const clean = (s) => (s || "").replace(/\\s+/g, " ").trim();
    const modelRe = /^(Auto|Gemini|GLM|Kimi|Llama|Mistral|OpenThai|Claude|DeepSeek|GPT|Qwen|MiniMax|Grok)\\b/i;
    const ta = Array.from(document.querySelectorAll("textarea")).find((el) => {
      const r = el.getBoundingClientRect();
      return r.width >= 100 && r.height >= 16;
    }) || null;
    const taR = ta ? ta.getBoundingClientRect() : null;
    const inComposerBand = (b) => {
      if (!taR) return false;
      const r = b.getBoundingClientRect();
      return (
        r.left >= taR.left - 40 &&
        r.right <= taR.right + 40 &&
        r.top >= taR.top - 20 &&
        r.top <= taR.bottom + 140
      );
    };
    const inNav = (b) => Boolean(b.closest("aside, nav"));
    const btns = Array.from(document.querySelectorAll("button")).filter((b) => {
      if (b.disabled) return false;
      const r = b.getBoundingClientRect();
      if (r.width < 36 || r.height < 18 || r.width > 360 || r.height > 72) return false;
      const txt = clean(b.innerText || b.textContent || "");
      return txt.length > 0 && txt.length <= 60 && modelRe.test(txt);
    });
    btns.sort((a, b) => {
      const ia = inComposerBand(a) ? 0 : 1;
      const ib = inComposerBand(b) ? 0 : 1;
      if (ia !== ib) return ia - ib;
      const na = inNav(a) ? 1 : 0;
      const nb = inNav(b) ? 1 : 0;
      if (na !== nb) return na - nb;
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      if (Math.abs(rb.top - ra.top) > 30) return rb.top - ra.top;
      return ra.left - rb.left;
    });
    const trigger = btns[0] || null;
  `;
  const findTriggerJs = `(() => {${pickTriggerHelper}
    if (!trigger) return { ok: false };
    const r = trigger.getBoundingClientRect();
    return {
      ok: true,
      current: clean(trigger.innerText || trigger.textContent || ""),
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
      inComposerBand: inComposerBand(trigger),
    };
  })()`;

  try {
    const trigger = await cdp.evalJs(findTriggerJs, 8_000).catch(() => null);
    if (!trigger?.ok) return result;
    result.currentModel = trigger.current || null;

    if (trigger.x > 0 && trigger.y > 0) {
      await cdpClickPoint(cdp, trigger.x, trigger.y);
    }
    const dlgDeadline = Date.now() + 4_500;
    let dlgOpen = false;
    while (Date.now() < dlgDeadline) {
      dlgOpen = await cdp
        .evalJs(`Boolean(document.querySelector('[role="dialog"], [data-radix-popper-content-wrapper]'))`, 3_000)
        .catch(() => false);
      if (dlgOpen) break;
      await sleep(250);
    }
    if (!dlgOpen) {
      await cdp.evalJs(`(() => {${pickTriggerHelper}
        trigger?.click?.();
      })()`, 3_000).catch(() => {});
      await sleep(500);
      dlgOpen = await cdp
        .evalJs(`Boolean(document.querySelector('[role="dialog"], [data-radix-popper-content-wrapper]'))`, 3_000)
        .catch(() => false);
      if (!dlgOpen) {
        if (targetNorm && result.currentModel && result.currentModel.toLowerCase() === targetNorm) {
          result.matchedRequested = true;
        }
        return result;
      }
    }

    // Click "สนทนา" tab inside the dialog when present
    const tabRes = await cdp.evalJs(`(() => {
      const dlg = document.querySelector('[role="dialog"], [data-radix-popper-content-wrapper]');
      if (!dlg) return null;
      const tab = Array.from(dlg.querySelectorAll('button, [role="tab"]')).find(
        (el) => (el.innerText || "").trim() === "สนทนา"
      );
      if (!tab) return null;
      const r = tab.getBoundingClientRect();
      tab.click();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`, 4_000).catch(() => null);
    if (tabRes) await sleep(350);

    const scanAndPickJs = `(() => {
      const target = ${JSON.stringify(targetNorm)};
      const dlg = document.querySelector('[role="dialog"], [data-radix-popper-content-wrapper]');
      if (!dlg) return { models: [], picked: null };
      const clean = (s) => (s || "").replace(/\\s+/g, " ").trim();
      const isActiveText = (t) => /^(เลือกแล้ว|ใช้งานอยู่|selected|active)$/i.test(t);
      const isPickText = (t) => /^(เลือก|select)$/i.test(t) || isActiveText(t);
      const isNoiseLine = (t) =>
        !t ||
        isPickText(t) ||
        /^(ใหม่|new|beta|pro|hot|แนะนำ|recommended|ยอดนิยม|popular|ตั้งค่าเพิ่มเติม|more settings)$/i.test(t);

      const pickBtns = Array.from(dlg.querySelectorAll("button")).filter((b) => {
        const txt = clean(b.innerText || "");
        if (!isPickText(txt)) return false;
        const isDisabled = b.disabled || b.getAttribute("aria-disabled") === "true";
        // Retain disabled buttons when they represent the currently active model
        return !isDisabled || isActiveText(txt);
      });

      const seen = new Set(["auto"]);
      const models = [{ label: "Auto", description: "เลือกโมเดลให้อัตโนมัติ" }];
      let exactCandidate = null;

      for (const btn of pickBtns) {
        let card = btn.parentElement;
        while (card && card !== dlg) {
          const parent = card.parentElement;
          if (!parent || parent === dlg) break;
          const countInParent = Array.from(parent.querySelectorAll("button")).filter((x) =>
            isPickText(clean(x.innerText || ""))
          ).length;
          if (countInParent > 1) break;
          card = parent;
        }
        if (!card) continue;
        const lines = (card.innerText || "")
          .split(/\\n+/)
          .map((x) => clean(x))
          .filter((x) => !isNoiseLine(x));
        const headingEl = card.querySelector("h1, h2, h3, h4, h5, [class*='font-semibold'], [class*='font-bold']");
        const heading = headingEl ? clean(headingEl.innerText || "") : "";
        const label = (heading && !isNoiseLine(heading) && heading.length <= 60 ? heading : (lines[0] || "")).slice(0, 60);
        if (!label || seen.has(label.toLowerCase())) continue;
        seen.add(label.toLowerCase());
        const descParts = lines.filter((l) => l !== label).slice(0, 2);
        const description = descParts.join(" · ").slice(0, 120);
        models.push({ label, description });

        if (target) {
          const low = label.toLowerCase();
          if (low === target && !exactCandidate) {
            exactCandidate = { btn, label, already: isActiveText(clean(btn.innerText || "")) };
          }
        }
      }

      if (target === "auto") {
        const autoBtn = Array.from(dlg.querySelectorAll('button, [role="button"], [role="option"]')).find((el) => {
          const txt = clean(el.innerText || "");
          return /^auto(\\s|$|·|-)/i.test(txt) && !el.disabled;
        });
        if (autoBtn) {
          autoBtn.scrollIntoView && autoBtn.scrollIntoView({ block: "center" });
          autoBtn.click();
          const confirmBtn = Array.from(dlg.querySelectorAll("button")).find((b) => /^(ยืนยัน|confirm)$/i.test(clean(b.innerText || "")) && !b.disabled);
          if (confirmBtn) confirmBtn.click();
          return { models, picked: "Auto" };
        }
      }

      const chosen = exactCandidate;
      if (chosen) {
        if (!chosen.already) {
          chosen.btn.scrollIntoView && chosen.btn.scrollIntoView({ block: "center" });
          chosen.btn.click();
        }
        return { models, picked: chosen.label, already: chosen.already };
      }

      return { models, picked: null };
    })()`;

    const scanRes = await cdp.evalJs(scanAndPickJs, 8_000).catch(() => null);
    if (Array.isArray(scanRes?.models) && scanRes.models.length > 0) {
      result.availableModels = scanRes.models;
    }

    if (scanRes?.picked) {
      await sleep(350);
      // Confirm button fallback if dialog stayed open
      await cdp.evalJs(`(() => {
        const dlg = document.querySelector('[role="dialog"], [data-radix-popper-content-wrapper]');
        if (!dlg) return;
        const confirmBtn = Array.from(dlg.querySelectorAll("button")).find(
          (b) => /^(ยืนยัน|confirm)$/i.test((b.innerText || "").trim()) && !b.disabled
        );
        if (confirmBtn) confirmBtn.click();
      })()`, 3_000).catch(() => {});
      await sleep(250);
      const stillOpen = await cdp
        .evalJs(`Boolean(document.querySelector('[role="dialog"], [data-radix-popper-content-wrapper]'))`, 2_000)
        .catch(() => false);
      if (stillOpen) await cdpPressEscape(cdp);
      const afterTrigger = await cdp.evalJs(findTriggerJs, 4_000).catch(() => null);
      const normModel = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
      if (afterTrigger?.current) {
        result.currentModel = afterTrigger.current;
      }
      const verified = Boolean(afterTrigger?.current && normModel(afterTrigger.current) === normModel(scanRes.picked));
      result.matchedRequested = verified;
      if (verified) {
        emit?.("model", `Selected AiPASS model "${afterTrigger.current}"`);
      } else {
        emit?.("model_warn", `Clicked AiPASS model "${scanRes.picked}" but trigger shows "${afterTrigger?.current || "unknown"}"`);
      }
    } else {
      await cdpPressEscape(cdp);
      await sleep(200);
      await cdp.evalJs(`(() => {
        const dlg = document.querySelector('[role="dialog"], [data-radix-popper-content-wrapper]');
        if (!dlg) return;
        const closeBtn = dlg.querySelector('button[aria-label*="Close" i], button[aria-label*="ปิด" i]');
        closeBtn?.click?.();
      })()`, 2_000).catch(() => {});
      if (targetNorm && result.currentModel && result.currentModel.toLowerCase() === targetNorm) {
        result.matchedRequested = true;
      }
    }
  } catch {
    await cdpPressEscape(cdp);
  }
  return result;
}

async function attachFilesToAipass(cdp, attachments, emit) {
  const validFiles = (attachments || []).filter((p) => typeof p === "string" && fs.existsSync(p));
  if (!validFiles.length) return;
  try {
    await cdp.send("DOM.getDocument", { depth: 0 }, 10_000);
    const evalRes = await cdp.send(
      "Runtime.evaluate",
      { expression: `document.querySelector('input[type="file"]')`, returnByValue: false },
      10_000
    );
    const objId = evalRes?.result?.objectId;
    if (!objId) {
      emit?.("attach_warn", "input[type=file] not found on AiPASS page");
      return;
    }
    const reqNode = await cdp.send("DOM.requestNode", { objectId: objId }, 10_000);
    const nodeId = reqNode?.nodeId;
    if (!nodeId) return;
    await cdp.send("DOM.setFileInputFiles", { files: validFiles, nodeId }, 15_000);
    emit?.("attach", `Attached ${validFiles.length} file(s) to AiPASS`);
    await sleep(1800);
  } catch (err) {
    emit?.("attach_warn", `AiPASS file upload failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function waitForAipassReady(cdp, { timeoutMs = 30_000, signal = null } = {}) {
  const deadline = Date.now() + timeoutMs;
  let state = null;
  let authHits = 0;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("Task cancelled");
    if (!cdp.isOpen()) {
      return {
        ok: false,
        needsAuth: false,
        disconnected: true,
        state,
        error: "Browser CDP connection closed while waiting for AiPASS.",
      };
    }
    state = await cdp.evalJs(buildAipassStateJs(), 8_000).catch(() => null);
    if (!state && !cdp.isOpen()) {
      return {
        ok: false,
        needsAuth: false,
        disconnected: true,
        state,
        error: "Browser CDP connection closed while waiting for AiPASS.",
      };
    }
    if (state?.isAuthWall) {
      authHits += 1;
      if (authHits >= 2) {
        return {
          ok: false,
          needsAuth: true,
          state,
          error: `Sign-in required on AiPASS (${state.url}). Run Takeover Login first.`,
        };
      }
    } else {
      authHits = 0;
    }
    if (state?.hasComposer) {
      return { ok: true, needsAuth: false, state };
    }
    await sleep(600);
  }
  return {
    ok: false,
    needsAuth: authHits > 0,
    state,
    error: `AiPASS chat composer did not load (${state?.url || AIPASS_CHAT_URL}).`,
  };
}

function buildAipassUsageObject(quota, modelInfo) {
  return {
    plan: "AIPASS",
    currentUsedPct: quota?.currentUsedPct ?? null,
    weeklyUsedPct: null,
    currentResetAt: quota?.currentResetAt ?? null,
    currentResetText: quota?.currentResetText ?? null,
    weeklyResetAt: null,
    weeklyResetText: null,
    ...(typeof quota?.creditsLimit === "number" ? { creditsLimit: quota.creditsLimit } : {}),
    ...(typeof quota?.creditsUsed === "number" ? { creditsUsed: quota.creditsUsed } : {}),
    ...(typeof quota?.creditsAvailable === "number" ? { creditsAvailable: quota.creditsAvailable } : {}),
    availableModels: modelInfo?.availableModels || [],
    currentModel: modelInfo?.currentModel || null,
    checkedAt: new Date().toISOString(),
  };
}

async function checkAipassStatus({ profileDir, startUrl = "", headless = true, timeoutMs = 30_000 }) {
  const targetUrl = isAipassUrl(startUrl) && !isEnterprisePortalUrl(startUrl) ? startUrl.trim() : AIPASS_CHAT_URL;
  const browser = await launchProfileBrowser({
    profileDir,
    headless,
    url: targetUrl,
  });
  try {
    const ready = await waitForAipassReady(browser.cdp, { timeoutMs });
    if (!ready.ok) {
      return { ok: false, needsAuth: Boolean(ready.needsAuth), error: ready.error };
    }
    await sleep(400);
    const [info, modelInfo] = await Promise.all([
      readAipassQuotaAndSession(browser.cdp),
      discoverAndSelectAipassModel(browser.cdp, null, null),
    ]);
    return {
      ok: true,
      needsAuth: false,
      detectedEmail: info.email || null,
      usage: buildAipassUsageObject(info.quota, modelInfo),
    };
  } finally {
    await browser.close().catch(() => {});
  }
}

async function runAipassWorker({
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
  const startUrl = isAipassThreadUrl(resumeTabUrl)
    ? resumeTabUrl.trim()
    : isAipassUrl(configuredStartUrl) && !isEnterprisePortalUrl(configuredStartUrl)
      ? configuredStartUrl.trim()
      : AIPASS_CHAT_URL;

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
    const ready = await waitForAipassReady(browser.cdp, { timeoutMs: 40_000, signal });
    if (!ready.ok) {
      return {
        outcome: ready.needsAuth ? "needs_auth" : "failed",
        tabUrl: ready.state?.url || startUrl,
        browserBin: browser.browserBin || null,
        isHeadlessShell: Boolean(browser.isHeadlessShell),
        error: ready.error,
      };
    }
    const state = ready.state;
    emit(
      "ready",
      `AiPASS loaded (${state.url}) [${browser.isHeadlessShell ? "chrome-headless-shell" : "chrome"}]`
    );

    const modelInfo = await discoverAndSelectAipassModel(browser.cdp, selectedModel, emit);
    if (selectedModel && !modelInfo.matchedRequested) {
      return {
        outcome: "failed",
        noFailover: true,
        tabUrl: state.url,
        browserBin: browser.browserBin || null,
        isHeadlessShell: Boolean(browser.isHeadlessShell),
        availableModels: modelInfo.availableModels,
        currentModel: modelInfo.currentModel,
        error: `Could not select requested AiPASS model "${selectedModel}" (current="${modelInfo.currentModel || "unknown"}"). Aborted to avoid unintended credit usage.`,
      };
    }

    if (Array.isArray(attachments) && attachments.length > 0) {
      await attachFilesToAipass(browser.cdp, attachments, emit);
    }

    const before = (await browser.cdp.evalJs(buildAipassStateJs(), 8_000).catch(() => null)) || {
      isGen: false,
      count: 0,
      lastLen: 0,
      lastHash: 5381,
    };

    const typeJs = `(() => {
      const promptText = ${JSON.stringify(String(prompt || ""))};
      const box = document.querySelector("textarea");
      if (!box) return { ok: false, error: "NO_TEXTAREA" };
      box.focus();
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
      if (setter) setter.call(box, promptText);
      else box.value = promptText;
      box.dispatchEvent(new Event("input", { bubbles: true }));
      box.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, len: (box.value || "").trim().length };
    })()`;
    const typeRes = await browser.cdp.evalJs(typeJs, 10_000);
    if (!typeRes?.ok || !typeRes?.len) {
      return {
        outcome: "failed",
        tabUrl: state.url,
        browserBin: browser.browserBin || null,
        isHeadlessShell: Boolean(browser.isHeadlessShell),
        error: `Could not insert prompt into AiPASS composer: ${JSON.stringify(typeRes)}`,
      };
    }

    await sleep(350);

    const sendBtnInfo = await browser.cdp.evalJs(`(() => {
      const btns = Array.from(document.querySelectorAll("button")).filter((b) => {
        if (b.disabled || b.getAttribute("aria-disabled") === "true") return false;
        const r = b.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const label = ((b.getAttribute("aria-label") || "") + " " + (b.innerText || "")).trim();
        if (/stop|หยุด|mic/i.test(label)) return false;
        return /^(send message|send|submit|ส่งข้อความ|ส่ง)$/i.test(label);
      });
      const btn = btns[btns.length - 1];
      if (!btn) return { found: false };
      const r = btn.getBoundingClientRect();
      return { found: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`, 8_000).catch(() => null);

    let sendMethod = "NONE";
    if (sendBtnInfo?.found && sendBtnInfo.x > 0 && sendBtnInfo.y > 0) {
      await cdpClickPoint(browser.cdp, sendBtnInfo.x, sendBtnInfo.y);
      sendMethod = "CDP_CLICK_SEND";
    } else {
      const enterSent = await browser.cdp.evalJs(`(() => {
        const box = document.querySelector("textarea");
        if (!box) return false;
        box.focus();
        box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
        return true;
      })()`, 5_000).catch(() => false);
      if (!enterSent) {
        return {
          outcome: "failed",
          tabUrl: state.url,
          browserBin: browser.browserBin || null,
          isHeadlessShell: Boolean(browser.isHeadlessShell),
          error: "Could not click Send button on AiPASS",
        };
      }
      sendMethod = "KEY_ENTER";
    }
    emit("sent", `Prompt submitted to AiPASS via ${sendMethod}`);

    const deadline = Date.now() + Math.max(30, Number(timeoutSec) || 300) * 1000;
    let seenNew = false;
    let stabilized = false;
    let cdpDisconnected = false;
    let stableCount = 0;
    let prevSig = "";
    let lastTabUrl = state.url;

    await sleep(1400);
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
      if (!browser.cdp.isOpen()) {
        cdpDisconnected = true;
        break;
      }
      const st = await browser.cdp.evalJs(buildAipassStateJs(), 10_000).catch(() => null);
      if (!st && !browser.cdp.isOpen()) {
        cdpDisconnected = true;
        break;
      }
      if (st) {
        if (st.url) lastTabUrl = st.url;
        if (st.isGen || st.count > before.count || st.lastHash !== before.lastHash) {
          seenNew = true;
        }
        if (seenNew && !st.isGen && st.lastLen > 0) {
          const sig = `${st.count}:${st.lastLen}:${st.lastHash}`;
          if (sig === prevSig) {
            stableCount += 1;
            if (stableCount >= 2) {
              stabilized = true;
              break;
            }
          } else {
            prevSig = sig;
            stableCount = 0;
          }
        } else {
          stableCount = 0;
        }
      }
      await sleep(1200);
    }

    if (cdpDisconnected) {
      return {
        outcome: "failed",
        tabUrl: lastTabUrl,
        browserBin: browser.browserBin || null,
        isHeadlessShell: Boolean(browser.isHeadlessShell),
        availableModels: modelInfo.availableModels,
        currentModel: modelInfo.currentModel,
        error: "Browser CDP connection closed while waiting for AiPASS response.",
      };
    }

    const extracted = await browser.cdp.evalJs(buildAipassExtractJs(), 15_000).catch(() => null);
    if (!extracted && !browser.cdp.isOpen()) {
      return {
        outcome: "failed",
        tabUrl: lastTabUrl,
        browserBin: browser.browserBin || null,
        isHeadlessShell: Boolean(browser.isHeadlessShell),
        availableModels: modelInfo.availableModels,
        currentModel: modelInfo.currentModel,
        error: "Browser CDP connection closed while extracting AiPASS response.",
      };
    }
    if (extracted?.url) lastTabUrl = extracted.url;
    const answer = String(extracted?.text || "").trim();

    const postInfo = await readAipassQuotaAndSession(browser.cdp);
    const usage = buildAipassUsageObject(postInfo.quota, modelInfo);

    if (Date.now() >= deadline && (!seenNew || !stabilized || !answer)) {
      return {
        outcome: "timeout",
        tabUrl: lastTabUrl,
        usage,
        browserBin: browser.browserBin || null,
        isHeadlessShell: Boolean(browser.isHeadlessShell),
        availableModels: modelInfo.availableModels,
        currentModel: modelInfo.currentModel,
        error: !seenNew
          ? `Timed out after ${timeoutSec}s waiting for a new AiPASS response.`
          : `Timed out after ${timeoutSec}s before AiPASS finished streaming.`,
      };
    }

    return {
      outcome: "dom_done",
      tabUrl: lastTabUrl,
      usage,
      browserBin: browser.browserBin || null,
      isHeadlessShell: Boolean(browser.isHeadlessShell),
      autoApprovedPermissions: [],
      availableModels: modelInfo.availableModels,
      currentModel: modelInfo.currentModel,
      images: [],
      chips: [],
      answer: answer || "(AiPASS worker finished without text output)",
    };
  } finally {
    await browser.close().catch(() => {});
  }
}


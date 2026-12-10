import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { browserManager } from "../src/agent/browser-manager.js";
import {
  computeSnapshotDiff,
  filterSnapshotLinesByQuery,
  normalizeTargetSpec
} from "../src/agent/browser-dom-helpers.js";
import { validateProfileName } from "../src/agent/browser-profiles.js";
import { sanitizeRecordedUrl } from "../src/agent/browser-recorder.js";

describe("Browser Engine v2 — Helpers", () => {
  it("computes incremental [new] snapshot diffs accurately and ignores shifted @eN indices", () => {
    const prev = ["[h1] Dashboard", "[@e1 button] Save"];
    const next = ["[h1] Dashboard", "[@e2 button] Save", "[@e3 button] Confirm", "Saved successfully"];
    const diff = computeSnapshotDiff(prev, next);
    expect(diff.stats).toEqual({ added: 2, unchanged: 2, total: 4 });
    expect(diff.lines).toEqual(["[new] [@e3 button] Confirm", "[new] Saved successfully"]);
  });

  it("validates profile names and blocks Windows reserved names and path traversal", () => {
    expect(validateProfileName("Work-Main_1")).toBe("work-main_1");
    expect(() => validateProfileName("con")).toThrow(/reserved Windows/i);
    expect(() => validateProfileName("NUL")).toThrow(/reserved Windows/i);
    expect(() => validateProfileName("com1")).toThrow(/reserved Windows/i);
    expect(() => validateProfileName("../escape")).toThrow(/Invalid browser profile name/i);
    expect(() => validateProfileName("")).toThrow(/Invalid browser profile name/i);
  });

  it("redacts sensitive query parameters and credentials in recorded URLs", () => {
    const clean = sanitizeRecordedUrl("https://user:pass@example.com/auth?code=abc123&token=xyz&tab=home");
    expect(clean.redacted).toBe(true);
    expect(clean.url).not.toContain("pass");
    expect(clean.url).not.toContain("abc123");
    expect(clean.url).not.toContain("xyz");
    expect(clean.url).toContain("tab=home");
  });

  it("filters snapshot lines by query with 1 line of context", () => {
    const lines = ["[h1] Title", "Alpha", "[@e1 button] Target Button", "Gamma", "Omega"];
    const filtered = filterSnapshotLinesByQuery(lines, "target");
    expect(filtered).toEqual(["Alpha", "[@e1 button] Target Button", "Gamma"]);
  });

  it("normalizes CSS, @eN ref, and semantic targets", () => {
    expect(normalizeTargetSpec("@e7").isRef).toBe(true);
    expect(normalizeTargetSpec("@e7").refId).toBe("e7");
    const sem = normalizeTargetSpec(undefined, { role: "button", text: "Send" });
    expect(sem.isRef).toBe(false);
    expect(sem.rawLabel).toContain('text="Send"');
    expect(() => normalizeTargetSpec(undefined, {})).toThrow("Either selector or a semantic target");
  });
});

describe("Browser Engine v2 — Real CDP Integration", () => {
  afterEach(async () => {
    await browserManager.close();
  });

  it("dispatches trusted CDP clicks, handles contenteditable + pressEnter, semantic targets, Shadow DOM, and stale ref self-healing", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
<head><title>Engine v2 SPA</title></head>
<body>
  <h1>SPA Playground</h1>
  <button id="trusted-btn">Send Message</button>
  <div id="trusted-log"></div>

  <div id="chat-box" contenteditable="true" role="textbox" aria-label="Chat Composer" style="border:1px solid #999;min-height:24px;width:240px;"></div>
  <div id="chat-log"></div>

  <select id="plan-select" aria-label="Plan">
    <option value="free">Free</option>
    <option value="pro">Pro Plan</option>
  </select>

  <div id="shadow-host"></div>
  <div id="dynamic-area">
    <button id="heal-btn">Re-render Me</button>
  </div>
  <div id="heal-log"></div>

  <script>
    console.log("noisy-boot-log-1");
    const trustedBtn = document.getElementById('trusted-btn');
    const trustedLog = document.getElementById('trusted-log');
    let sawPointerDown = false;
    trustedBtn.addEventListener('pointerdown', (e) => { sawPointerDown = e.isTrusted; });
    trustedBtn.addEventListener('click', (e) => {
      trustedLog.textContent = JSON.stringify({ isTrusted: e.isTrusted, sawPointerDown });
    });

    const chatBox = document.getElementById('chat-box');
    const chatLog = document.getElementById('chat-log');
    chatBox.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        chatLog.textContent = 'SENT:' + chatBox.textContent.trim();
      }
    });

    // Open Shadow DOM button
    const host = document.getElementById('shadow-host');
    const shadow = host.attachShadow({ mode: 'open' });
    const sBtn = document.createElement('button');
    sBtn.id = 'shadow-action';
    sBtn.textContent = 'Shadow Click';
    sBtn.addEventListener('click', () => {
      const p = document.createElement('p');
      p.textContent = 'SHADOW_OK';
      document.body.appendChild(p);
    });
    shadow.appendChild(sBtn);

    document.getElementById('heal-btn').addEventListener('click', () => {
      document.getElementById('heal-log').textContent = 'HEALED_CLICK_OK';
    });
  </script>
</body>
</html>`);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing server port");

    try {
      await browserManager.navigate({ url: `http://127.0.0.1:${address.port}/`, timeoutMs: 15_000 });

      // 1. Snapshot omits consoleLogs by default, includes them when opted in
      const snap = await browserManager.snapshot({ mode: "compact" });
      expect(snap.consoleLogs).toBeUndefined();
      expect(snap.consoleCount).toBeGreaterThanOrEqual(1);
      expect(snap.htmlSnippet).toContain("SPA Playground");
      expect(snap.htmlSnippet).toContain("Send Message");
      expect(snap.htmlSnippet).toContain("Shadow Click");

      const snapWithConsole = await browserManager.snapshot({ mode: "interactive", includeConsole: true });
      expect(Array.isArray(snapWithConsole.consoleLogs)).toBe(true);
      expect(snapWithConsole.consoleLogs!.some(m => m.text.includes("noisy-boot-log-1"))).toBe(true);

      // 2. Real trusted CDP click via semantic target (no CSS selector needed)
      const clickRes = await browserManager.click({ target: { role: "button", text: "Send Message" } });
      expect(clickRes.ok).toBe(true);
      expect(clickRes.trusted).toBe(true);
      const trustedSnap = await browserManager.snapshot({ textOnly: true, selector: "#trusted-log" });
      const parsedTrusted = JSON.parse(trustedSnap.textContent || "{}");
      expect(parsedTrusted.isTrusted).toBe(true);
      expect(parsedTrusted.sawPointerDown).toBe(true);

      // 3. Contenteditable typing via CDP Input.insertText + pressEnter in one call
      const typeRes = await browserManager.type({
        target: { label: "Chat Composer" },
        text: "สวัสดี Nomsod v2",
        pressEnter: true
      });
      expect(typeRes.ok).toBe(true);
      expect(typeRes.inputMode).toBe("insertText");
      expect(typeRes.pressedEnter).toBe(true);
      const chatSnap = await browserManager.snapshot({ textOnly: true, selector: "#chat-log" });
      expect(chatSnap.textContent).toBe("SENT:สวัสดี Nomsod v2");

      // 4. Shadow DOM piercing click + waitFor(text) + diff snapshot
      await browserManager.snapshot({ mode: "compact" }); // baseline
      await browserManager.click({ target: { text: "Shadow Click" } });
      const waitRes = await browserManager.waitFor({ text: "SHADOW_OK", timeoutMs: 5000 });
      expect(waitRes.ok).toBe(true);
      const diffSnap = await browserManager.snapshot({ mode: "compact", diff: true });
      expect(diffSnap.htmlSnippet).toContain("[new] SHADOW_OK");
      expect(diffSnap.diffStats?.added).toBeGreaterThanOrEqual(1);

      // 5. Query filter (browser_find style)
      const querySnap = await browserManager.snapshot({ mode: "compact", query: "SHADOW_OK" });
      expect(querySnap.htmlSnippet).toContain("SHADOW_OK");
      expect(querySnap.htmlSnippet).not.toContain("SPA Playground");

      // 6. Stale @eN ref self-healing fallback
      const fullSnap = await browserManager.snapshot({ mode: "interactive" });
      const healMatch = /\[@(e\d+)[^\]]*\]\s*Re-render Me/.exec(fullSnap.htmlSnippet);
      expect(healMatch).toBeTruthy();
      const healRef = `@${healMatch![1]}`;
      // Simulate SPA replacing the DOM node (wiping data-nomsod-ref)
      await (browserManager as any).send("Runtime.evaluate", {
        expression: `(() => {
          const area = document.getElementById('dynamic-area');
          area.innerHTML = '<button id="heal-btn-2">Re-render Me</button>';
          document.getElementById('heal-btn-2').addEventListener('click', () => {
            document.getElementById('heal-log').textContent = 'HEALED_CLICK_OK';
          });
        })()`
      });
      const healedClick = await browserManager.click({ selector: healRef });
      expect(healedClick.ok).toBe(true);
      expect(healedClick.healedRef).toBe(true);
      const healLog = await browserManager.snapshot({ textOnly: true, selector: "#heal-log" });
      expect(healLog.textContent).toBe("HEALED_CLICK_OK");
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 45_000);

  it("runs batched browser_run_steps with select, wait, atomic file chooser upload, and observe diff", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-v2-upload-"));
    const sampleFile = path.join(tmpDir, "avatar.txt");
    await fs.writeFile(sampleFile, "cat-avatar-bytes", "utf8");

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
<head><title>Batch Flow</title></head>
<body>
  <input id="q" placeholder="Search bots" />
  <select id="tier">
    <option value="std">Standard</option>
    <option value="ent">Enterprise</option>
  </select>
  <button id="go">Apply</button>
  <button id="proxy-upload">Choose Avatar</button>
  <div id="status">IDLE</div>
  <div id="upload-status">NO_FILE</div>
  <script>
    document.getElementById('go').addEventListener('click', () => {
      setTimeout(() => {
        const q = document.getElementById('q').value;
        const tier = document.getElementById('tier').value;
        document.getElementById('status').textContent = 'APPLIED:' + q + ':' + tier;
      }, 60);
    });
    document.getElementById('proxy-upload').addEventListener('click', () => {
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.addEventListener('change', () => {
        const f = inp.files && inp.files[0];
        document.getElementById('upload-status').textContent = f ? ('UPLOADED:' + f.name) : 'EMPTY';
      });
      inp.click();
    });
  </script>
</body>
</html>`);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing server port");

    try {
      const batch = await browserManager.runSteps({
        steps: [
          { action: "navigate", url: `http://127.0.0.1:${address.port}/` },
          { action: "type", target: { placeholder: "Search bots" }, text: "@nomsod_mcp_bot" },
          { action: "select", selector: "#tier", value: "ent" },
          { action: "click", target: { role: "button", text: "Apply" } },
          { action: "wait", text: "APPLIED:@nomsod_mcp_bot:ent", timeoutMs: 5000 },
          { action: "upload", triggerSelector: "#proxy-upload", files: [sampleFile] },
          { action: "wait", text: "UPLOADED:avatar.txt", timeoutMs: 5000 }
        ],
        observe: "compact"
      });

      expect(batch.ok).toBe(true);
      expect(batch.completedSteps).toBe(7);
      expect(batch.totalSteps).toBe(7);
      expect(batch.snapshot?.htmlSnippet).toContain("APPLIED:@nomsod_mcp_bot:ent");
      expect(batch.snapshot?.htmlSnippet).toContain("UPLOADED:avatar.txt");
    } finally {
      await browserManager.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 45_000);

  it("traverses deeply nested wrapper divs & focusable container divs in default snapshot and opens new tabs via CDP Target.createTarget", async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      if (req.url === "/tab2") {
        res.end(`<!doctype html><html><head><title>Second Tab Page</title></head><body><h1>Tab Two Loaded</h1><a href="/done">Continue</a></body></html>`);
        return;
      }
      // Build 22 nested wrapper divs + an unlabeled tabindex="0" wrapper around links (like Google Search)
      const openDivs = "<div>".repeat(20) + '<div tabindex="0"><div>';
      const closeDivs = "</div></div>" + "</div>".repeat(20);
      res.end(`<!doctype html>
<html>
<head><title>Deep DOM Page</title></head>
<body>
  ${openDivs}
    <a id="deep-link" href="/tab2">Deep Result Link</a>
    <button id="deep-btn">Deep Action</button>
  ${closeDivs}
</body>
</html>`);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing server port");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      await browserManager.navigate({ url: `${baseUrl}/`, timeoutMs: 15_000 });

      // Default maxDepth (6) must still find elements nested 22+ divs deep and inside tabindex="0" wrapper divs
      const compactSnap = await browserManager.snapshot({ mode: "compact" });
      expect(compactSnap.htmlSnippet).toContain("Deep Result Link");
      expect(compactSnap.htmlSnippet).toContain("Deep Action");

      const interactiveSnap = await browserManager.snapshot({ mode: "interactive" });
      expect(interactiveSnap.htmlSnippet).toContain("Deep Result Link");
      expect(interactiveSnap.htmlSnippet).toContain("Deep Action");
      expect(interactiveSnap.htmlSnippet).not.toMatch(/\[@e\d+\s+div\]/);

      // Open a new tab via CDP Target.createTarget without disturbing Tab 1
      const tab2 = await browserManager.newTab({ url: `${baseUrl}/tab2`, timeoutMs: 15_000 });
      expect(tab2.ok).toBe(true);
      expect(tab2.selected).toBe(true);
      expect(tab2.title).toBe("Second Tab Page");
      expect(tab2.url).toContain("/tab2");

      const tabs = await browserManager.listTabs();
      expect(tabs.tabs.length).toBeGreaterThanOrEqual(2);
      expect(tabs.tabs.some(t => t.id === tab2.targetId && t.selected)).toBe(true);

      // Open a background tab (select: false) without switching away from Tab 2
      const bgTab = await browserManager.newTab({ url: `${baseUrl}/`, select: false });
      expect(bgTab.ok).toBe(true);
      expect(bgTab.selected).toBe(false);
      const tabsAfterBg = await browserManager.listTabs();
      expect(tabsAfterBg.tabs.some(t => t.id === tab2.targetId && t.selected)).toBe(true);
      expect(tabsAfterBg.tabs.some(t => t.id === bgTab.targetId && !t.selected)).toBe(true);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 45_000);

  it("blocks javascript:/file: URLs, strips query tokens from navigate/snapshot, fails fast on active dialogs, and updates controlled selects", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
<head><title>Hardening Check</title></head>
<body>
  <textarea id="secret-area">PRIVATE_NOTE_TEXT</textarea>
  <a id="token-link" href="/next?token=secret123#frag">Next</a>
  <select id="ctrl-select"><option value="a">Alpha</option><option value="b">Beta</option></select>
  <div id="tracker-log"></div>
  <button id="dlg-btn" onclick="alert('Blocking Alert')">Open Alert</button>
  <script>
    const sel = document.getElementById('ctrl-select');
    sel._valueTracker = {
      last: 'a',
      setValue(v) { this.last = v; document.getElementById('tracker-log').textContent = 'TRACKED:' + v + '->' + sel.value; }
    };
  </script>
</body>
</html>`);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing server port");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      await expect(browserManager.navigate({ url: "javascript:alert(1)" })).rejects.toThrow(/Blocked navigation/i);
      await expect(browserManager.navigate({ url: "file:///C:/Windows/win.ini" })).rejects.toThrow(/Blocked navigation/i);

      const nav = await browserManager.navigate({ url: `${baseUrl}/?access_token=topsecret999#hash`, timeoutMs: 15_000 });
      expect(nav.url).toBe(`${baseUrl}/`);
      expect(nav.url).not.toContain("topsecret999");

      const fullSnap = await browserManager.snapshot({ mode: "full" });
      expect(fullSnap.url).toBe(`${baseUrl}/`);
      expect(fullSnap.htmlSnippet).not.toContain("PRIVATE_NOTE_TEXT");
      expect(fullSnap.htmlSnippet).not.toContain("secret123");

      const selRes = await browserManager.selectOption({ selector: "#ctrl-select", value: "b" });
      expect(selRes.ok).toBe(true);
      const trackerSnap = await browserManager.snapshot({ textOnly: true, selector: "#tracker-log" });
      expect(trackerSnap.textContent).toBe("TRACKED:a->b");

      // Trigger JS alert and verify snapshot/click fail fast instead of hanging 30s
      await browserManager.click({ selector: "#dlg-btn" });
      await new Promise(r => setTimeout(r, 150));
      await expect(browserManager.snapshot({ mode: "compact" })).rejects.toThrow(/blocking the page/i);
      const handled = await browserManager.dialog({ action: "accept" });
      expect(handled.ok).toBe(true);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 45_000);

  it("persists localStorage/cookies across close & reopen with browser_profile and supports list/status/delete", async () => {
    const tmpProfiles = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-profiles-test-"));
    const prevEnv = process.env.NOMSOD_BROWSER_PROFILES_DIR;
    process.env.NOMSOD_BROWSER_PROFILES_DIR = tmpProfiles;

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
<head><title>Profile Persistence</title></head>
<body>
  <button id="save-btn" onclick="localStorage.setItem('nomsod_key', 'PERSISTED_42'); document.getElementById('val').textContent = localStorage.getItem('nomsod_key');">Save</button>
  <div id="val"></div>
  <script>document.getElementById('val').textContent = localStorage.getItem('nomsod_key') || 'EMPTY';</script>
</body>
</html>`);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing server port");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const opened1 = await browserManager.profile({ action: "open", profile: "test-work", headless: true, url: `${baseUrl}/` });
      expect(opened1.ok).toBe(true);
      expect(opened1.profile).toBe("test-work");
      await browserManager.click({ selector: "#save-btn" });
      const snap1 = await browserManager.snapshot({ textOnly: true, selector: "#val" });
      expect(snap1.textContent).toBe("PERSISTED_42");

      const status = await browserManager.profile({ action: "status" });
      expect(status.activeProfile).toBe("test-work");

      // Close and reopen the same profile — localStorage must survive
      await browserManager.close();
      const opened2 = await browserManager.profile({ action: "open", profile: "test-work", headless: true, url: `${baseUrl}/` });
      expect(opened2.ok).toBe(true);
      const snap2 = await browserManager.snapshot({ textOnly: true, selector: "#val" });
      expect(snap2.textContent).toBe("PERSISTED_42");

      const listed = await browserManager.profile({ action: "list" }) as { profiles: Array<{ name: string; active: boolean }> };
      expect(listed.profiles.some(p => p.name === "test-work" && p.active)).toBe(true);

      await browserManager.close();
      const deleted = await browserManager.profile({ action: "delete", profile: "test-work" });
      expect(deleted.deleted).toBe(true);
    } finally {
      await browserManager.close();
      if (prevEnv === undefined) delete process.env.NOMSOD_BROWSER_PROFILES_DIR;
      else process.env.NOMSOD_BROWSER_PROFILES_DIR = prevEnv;
      await fs.rm(tmpProfiles, { recursive: true, force: true });
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 60_000);

  it("records durable workflow steps with browser_record and redacts password, OTP, and raw @eN refs", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
<head><title>Recorder Test</title></head>
<body>
  <input id="user-email" placeholder="Work Email" />
  <input id="user-pass" type="password" name="password" placeholder="Password" />
  <input id="otp-box" autocomplete="one-time-code" aria-label="Verification Code" />
  <button id="login-btn">Sign In</button>
</body>
</html>`);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing server port");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      await browserManager.record({ action: "start" });
      await browserManager.navigate({ url: `${baseUrl}/login?token=leak_me_123`, timeoutMs: 15_000 });
      const snap = await browserManager.snapshot({ mode: "interactive" });
      const btnMatch = /\[@(e\d+)[^\]]*\]\s*Sign In/.exec(snap.htmlSnippet);
      expect(btnMatch).toBeTruthy();

      await browserManager.type({ target: { placeholder: "Work Email" }, text: "alice@example.com" });
      await browserManager.type({ selector: "#user-pass", text: "SuperSecretPassword!" });
      await browserManager.type({ selector: "#otp-box", text: "847291" });
      await browserManager.click({ selector: `@${btnMatch![1]}` });
      await browserManager.record({ action: "stop" });

      const exported = await browserManager.record({ action: "export", format: "steps_json" }) as {
        steps: Array<Record<string, any>>;
        redactedCount: number;
      };
      expect(exported.steps.length).toBe(5);
      expect(exported.redactedCount).toBeGreaterThanOrEqual(3);
      const serialized = JSON.stringify(exported.steps);
      expect(serialized).not.toContain("leak_me_123");
      expect(serialized).not.toContain("SuperSecretPassword!");
      expect(serialized).not.toContain("847291");
      expect(serialized).not.toMatch(/@e\d+/);
      expect(serialized).toContain("{{SECRET:");
      expect(serialized).toContain("alice@example.com");

      const skill = await browserManager.record({ action: "export", format: "skill_md", skillName: "Login Flow" }) as {
        skillName: string;
        content: string;
      };
      expect(skill.skillName).toBe("login-flow");
      expect(skill.content).toContain("name: login-flow");
      expect(skill.content).not.toContain("SuperSecretPassword!");
      await browserManager.record({ action: "clear" });
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 45_000);

  it("handles bounded browser_takeover wait non-fatally and completes when condition matches", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Takeover Page</title></head><body><h1 id="state">WAITING</h1></body></html>`);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing server port");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      // Navigate in headless first, then test bounded takeover wait on active session
      await browserManager.navigate({ url: `${baseUrl}/`, timeoutMs: 15_000 });
      const waitingRes = await browserManager.takeover({ action: "wait", text: "NEVER_APPEARS", timeoutMs: 600 });
      expect(waitingRes.ok).toBe(true);
      expect(waitingRes.status).toBe("waiting");

      const matchedRes = await browserManager.takeover({ action: "wait", text: "WAITING", timeoutMs: 3000 });
      expect(matchedRes.ok).toBe(true);
      expect(matchedRes.status).toBe("completed");

      const finRes = await browserManager.takeover({ action: "finish" });
      expect(finRes.ok).toBe(true);
      expect(finRes.status).toBe("finished");
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 45_000);
});

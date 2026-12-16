# Nomsod MCP Browser Engine — Benchmark Scorecard & Upgrade Roadmap

- **วันที่ประเมิน:** 2026-12-16
- **Baseline เวอร์ชัน:** Nomsod MCP `0.4.153`
- **ขอบเขตโค้ดเบสปัจจุบัน:** 22 ไฟล์ TypeScript (`src/agent/browser-*.ts`, `src/agent/actions-browser.ts`, `src/gateway/tools/browser.ts`, `src/shared/browser-types.ts`), 7,612 LOC, 23 MCP tools
- **Repo ที่นำมาเปรียบเทียบ:**
  - [vercel-labs/agent-browser](https://github.com/vercel-labs/agent-browser) (`v0.45.1`, Dec 2026)
  - [browser-use/browser-use](https://github.com/browser-use/browser-use) (`v1.0–1.0.12`) & [browser-use/browser-harness](https://github.com/browser-use/browser-harness)
  - [ChromeDevTools/chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp) (`v1.16.0`)
  - [microsoft/playwright-mcp](https://github.com/microsoft/playwright-mcp) (`v0.0.87`)
  - [browserbase/stagehand](https://github.com/browserbase/stagehand) (`v4`)
  - [Chrome WebMCP](https://developer.chrome.com/docs/ai/webmcp) (Chrome 149–160 Origin Trial) & [googlechromelabs/webmcp-tools](https://github.com/googlechromelabs/webmcp-tools)

## 1. ตารางให้คะแนนเปรียบเทียบ 10 มิติ (เต็ม 10 คะแนน)

| # | มิติการประเมิน | Nomsod MCP | agent-browser v0.45 | browser-use 1.0 | DevTools / PW / Stagehand |
| :-: | :--- | :-: | :-: | :-: | :-: |
| 1 | Lifecycle, Profiles & Attach | **8.0** | 9.5 | 8.0 | 8.5 |
| 2 | Snapshot & Element Addressing | **6.5** | 9.5 | 8.0 | 8.5 |
| 3 | Action Reliability & Hit-Testing | **6.5** | 9.5 | 8.5 | 8.5 |
| 4 | Stealth, Bot-Evasion & Takeover | **7.5** | 7.0 | 9.5 | 6.0 |
| 5 | Multi-Step, Workflow & Replay | **7.0** | 9.5 | 9.0 | 8.0 |
| 6 | Diagnostics, Mock & Profiling | **5.5** | 8.5 | 6.5 | 9.5 |
| 7 | Visual, Screenshot & Streaming | **5.5** | 9.0 | 8.5 | 8.0 |
| 8 | WebMCP & Native AI Protocol | **0.0** | 9.0 | 5.0 | 9.5 |
| 9 | Security, SSRF & Prompt-Injection | **7.0** | 9.5 | 8.5 | 7.5 |
| 10 | Self-Healing & Recovery | **7.0** | 8.5 | 9.5 | 8.5 |
| | **คะแนนรวม (เต็ม 100)** | **60.5** | **89.5** | **81.0** | **82.5** |

> หมายเหตุ: หากไม่นับมิติที่ 8 (WebMCP ซึ่งเพิ่งอยู่ในช่วง Origin Trial) คะแนนเฉลี่ยปัจจุบันของ Nomsod MCP อยู่ที่ **6.72 / 10**

## 2. สรุปสถานะปัจจุบันของ Nomsod MCP

### จุดแข็งที่เหนือกว่าหรือเทียบชั้นผู้นำ
- **Zero-Playwright Raw CDP Architecture:** เชื่อมต่อ CDP ตรงผ่าน `ws` โดยไม่ต้องแบก dependency ของ Playwright, มี `AsyncLocalStorage` mutex, `closeGeneration` race guard และ idle auto-close (`NOMSOD_BROWSER_IDLE_MS`, 10 นาที)
- **Persistent Profile Locking:** `browser_profile` ใช้ `.nomsod-lock.json` แบบ atomic hard-link exclusive lock พร้อม PID stale recovery และ symlink/Session 0 guard
- **Chrome 136+ Dialog Auto-Approval:** `browser_connect` รองรับ `DevToolsActivePort` fallback และใช้ CUA อนุมัติกล่อง "Allow remote debugging?" อัตโนมัติทั้งภาษาไทยและอังกฤษ
- **Human-in-the-Loop Takeover:** `browser_takeover` (`start`/`wait`/`finish`) สลับ headless ↔ headed พร้อมย้ายคุกกี้ (`Network.getAllCookies`/`setCookies`) สำหรับแก้ CAPTCHA/2FA
- **Workflow Runner & Recorder:** `browser_run_steps` (1–32 ขั้นตอน + trailing `observe`) และ `browser_record` แปลง `@eN` เป็น semantic target, mask secret (`{{SECRET:...}}`) และส่งออก `steps_json` หรือ `SKILL.md`
- **Stale Ref Auto-Healing:** ซ่อม ref เก่าอัตโนมัติเมื่อ match ไม่กำกวม (`__nomsodFindUniqueFallback`, `healedRef: true`), auto-reattach เมื่อ WS หลุด และจำกัด `MAX_PENDING_CDP_REQUESTS = 128`
- **Security Baseline:** Loopback-only WS (`assertLoopbackWsUrl`), จำกัด scheme เฉพาะ `http:`/`https:`/`about:blank`, `safeUrl` ตัด query/hash/credentials, mask secret (`Bearer`, JWT, `sk-`/`ghp_`/`AIza`), upload validation กัน symlink

### ช่องว่างสำคัญที่ตรวจพบ
1. **DOM Mutation สำหรับ Ref (`data-nomsod-ref="eN"`):** ถูกจับได้ง่ายโดย `MutationObserver` / anti-bot และไม่สามารถเข้าถึง closed Shadow DOM
2. **ไม่มี OOPIF (Cross-Origin Iframe):** รองรับเฉพาะ same-process iframe (`createIsolatedWorld`) และยังขาดพารามิเตอร์ `frame` บน `hover`/`scroll`/`select`/`wait`/`upload`
3. **ไม่มี Hit-Testing & Actionability Polling:** ไม่ตรวจ `document.elementsFromPoint(x, y)` ก่อนคลิก ทำให้คลิกทะลุ modal/overlay เงียบ ๆ และมี silent fallback `el.click()` บน element ขนาด `0×0`
4. **SSRF & Prompt Injection:** มีไฟล์ `src/shared/ssrf-ip.ts` อยู่ใน repo แล้วแต่ยังไม่ถูกเชื่อมเข้า `assertNavigableUrl` และยังไม่มี Content Boundaries ห่อข้อมูล DOM ที่ส่งกลับให้โมเดล
5. **Single-Session Singleton & Tab Management:** ยังไม่มี `browser_close_tab`, auto-track popup หรือระบบ tab ownership สำหรับหลายเอเจนต์
6. **Observability & Network Mocking:** ยังไม่มี `Fetch.enable` mock/intercept, HAR export, CPU/network throttling, geolocation/timezone emulation, Web Vitals, axe-core หรือ `Page.startScreencast`
7. **Timeout & Replay:** ยังไม่มี 50s chunked non-timeout reply สำหรับงานยาว และยังไม่มี HTTP-first replay สำหรับ saved flows
8. **WebMCP:** ยังไม่รองรับ Chrome WebMCP CDP Domain (`WebMCP.enable`, `invokeTool`)

## 3. นวัตกรรมอ้างอิงจาก Repo ชั้นนำ

- **agent-browser (`v0.45.1`):**
  - Single-pass `Accessibility.getFullAXTree` (#2509) + persistent `@eN` across BFCache (#1812, #2772)
  - Snapshot Hints (#2578, #2837): เติม `hint="icon:...; img:...; data-testid:...; in:..."` ให้ปุ่มที่ชื่อซ้ำหรือไม่มีชื่อ
  - OOPIF iframe inlining ลึก 4 ชั้น (#869, #949, #2739) + modal scoping (`aria-modal="true"`, #2894)
  - Hit-testing + Loud Click Failures (`covered by <div#consent-banner>`, #1432, #2611) + stable form error codes (`not_editable`, `read_only`, `option_not_found`, #2687)
  - Saved Flows 3-Tier Replay: Direct HTTP (RFC 6265 jar + SSRF guard) → in-page `fetch` → browser replay + `--allow-write` guard (#2937–#2945)
  - Latest-wins WebSocket frame streaming ลด click latency จาก 2,471 ms เหลือ 6 ms (#1594, #1627)
  - Content Boundaries (`AGENT_BROWSER_CONTENT_BOUNDARIES`, #2858) + WebMCP default-on (#1760, #2840)
- **browser-use (`v1.0–1.0.12`) & browser-harness:**
  - DevTools Overlay Highlight แทน DOM injection (#6611) → 97.6% Stealth Bench V2
  - 50s chunked non-timeout `browser_exec` (#6477) ป้องกัน MCP client timeout ที่ 60s
  - Auto-Judge + Site Gotchas (#6398, #6457) ต่อท้าย conversation เดิมเพื่อ reuse prompt cache
  - Multi-agent tab ownership (`BH_OWNER`, `tab-taken`/`tab-closed`) + frame-verified `type_secret()` (#6455)
- **chrome-devtools-mcp (`v1.16.0`) / playwright-mcp (`v0.0.87`) / stagehand (`v4`) / WebMCP:**
  - Portless `--autoConnect` (Chrome 144+), page-scoped network mocks (#3384), inline `lighthouse_audit`, `emulate`, `set_logpoints` (#3211)
  - Click/hover hit-testing (stagehand #3647), self-healing cached `act()`, `webmcp_<tool>` auto-bridge (playwright-mcp v0.0.84+)
  - Chrome WebMCP CDP Domain (`WebMCP.enable`, `toolsAdded`/`toolsRemoved`, `invokeTool`, `toolResponded`, `cancelInvocation`) + security annotations (`untrustedContentHint`, `consequentialHint`, `readOnlyHint`)

## 4. แผนอัปเกรด Nomsod MCP (3 Phases)

### Phase 1: Quick Wins — High Impact, Low Risk (เป้าหมาย: 60.5 → ~75.5 / 100) ✅ PASSED REVIEW

- [x] **1.1 Hit-Testing & Loud Click Failures**
  - **ไฟล์:** `src/agent/browser-input-actions.ts`, `src/agent/browser-page-actions.ts`
  - **งาน:** ตรวจ `document.elementsFromPoint(x, y)` ก่อนยิง CDP click; หากถูก element อื่นบังให้คืน error ที่ระบุ selector/tag ของตัวบังชัดเจน (เช่น `covered by <div#cookie-modal>`); ถอด silent `el.click()` fallback บน element ขนาด `0×0`; เพิ่ม actionability auto-wait polling (visible + enabled + stable bounding box) บน `click`/`type`/`select`/`hover`
- [x] **1.2 SSRF Guard & Prompt-Injection Content Boundaries**
  - **ไฟล์:** `src/agent/browser-chrome-discovery.ts`, `src/agent/browser-frame-and-snapshot.ts`, `src/shared/ssrf-ip.ts`
  - **งาน:** เชื่อม `src/shared/ssrf-ip.ts` เข้ากับ `assertNavigableUrl` พร้อม opt-in allowlist สำหรับ `localhost`/LAN; ห่อข้อความ DOM/snapshot ด้วย content boundary delimiter ป้องกัน prompt injection จากหน้าเว็บ
- [x] **1.3 Snapshot Hints สำหรับปุ่มไม่มีชื่อหรือชื่อซ้ำ**
  - **ไฟล์:** `src/agent/browser-cdp-scripts.ts`, `src/agent/browser-frame-and-snapshot.ts`
  - **งาน:** เติม `hint="icon:...; data-testid:...; in:<row/heading>"` อัตโนมัติสำหรับ interactive elements ที่ไม่มี accessible name หรือมีชื่อซ้ำกันในหน้าเดียวกัน
- [x] **1.4 Stealth Launch Flags & Extended Input**
  - **ไฟล์:** `src/agent/browser-launcher.ts`, `src/agent/browser-input-actions.ts`
  - **งาน:** เพิ่ม `--disable-blink-features=AutomationControlled`; ขยาย `browser_keypress` ให้รองรับปุ่มมาตรฐานครบและ OS-aware `Cmd`/`Ctrl`; เพิ่ม CDP `mouseWheel` และ drag-and-drop; ขยาย stale-ref auto-healing ให้ครอบคลุม `waitFor`/`scroll`/`uploadFiles` พร้อม retry เมื่อเจอ `Execution context was destroyed`

### Phase 2: Core Architecture — ยกระดับแกนกลางเทียบชั้นผู้นำ (เป้าหมาย: 75.5 → ~87.5 / 100) ✅ PASSED REVIEW

- [x] **2.1 CDP AXTree + `backendNodeId` + DevTools Overlay Highlight**
  - **ไฟล์:** `src/agent/browser-frame-and-snapshot.ts`, `src/agent/browser-cdp-scripts.ts`, `src/shared/browser-types.ts`
  - **งาน:** ย้ายจากการฉีด `data-nomsod-ref="eN"` ลง DOM ไปใช้ `Accessibility.getFullAXTree` + mapping `ref -> backendNodeId` + `DOM.resolveNode`; ใช้ `Overlay.highlightNode` แทน DOM highlight เพื่อความ stealth และทะลุ closed Shadow DOM; เพิ่ม modal scoping (`aria-modal="true"`)
- [x] **2.2 OOPIF Cross-Origin Iframe & Multi-Agent Tab Ownership**
  - **ไฟล์:** `src/agent/browser-cdp-connection.ts`, `src/agent/browser-navigation-and-tabs.ts`, `src/agent/browser-manager.ts`, `src/gateway/tools/browser.ts`
  - **งาน:** เปิด `Target.setAutoAttach({ autoAttach: true, waitForDebuggerOnStart: false, flatten: true })` เพื่อรองรับ cross-origin iframe ลึกหลายชั้น; เพิ่มพารามิเตอร์ `frame` ให้ครบทุก action; เพิ่ม `browser_close_tab`, auto-track popup และระบบ tab ownership (`tab-taken`/`tab-closed`) สำหรับ multi-agent
- [x] **2.3 50s Chunked Non-Timeout MCP & Network Mocking / Observability**
  - **ไฟล์:** `src/agent/browser-workflow-runner.ts`, `src/agent/browser-diagnostics.ts`, `src/gateway/tools/browser.ts`
  - **งาน:** ทำ 50s chunked continuation สำหรับ `browser_run_steps` กัน MCP client timeout; เพิ่ม `Fetch.enable` request mocking/interception; เพิ่ม HAR 1.2 export, emulation (CPU/network throttling, geolocation, timezone) และ Web Vitals (`LCP`/`CLS`/`INP`)
- [x] **2.4 Screenshot Compression & Screencast Ring Buffer**
  - **ไฟล์:** `src/agent/browser-page-actions.ts`, `src/gateway/tools/browser.ts`
  - **งาน:** รองรับ JPEG/WebP + `clip` region ใน `browser_screenshot` และพิจารณา `Page.startScreencast` latest-wins frame buffer

### Phase 3: Next-Gen 2026+ — ก้าวนำมาตรฐานใหม่ (เป้าหมาย: ~90+ / 100) ✅ PASSED REVIEW

- [x] **3.1 WebMCP CDP Discovery & Invocation**
  - **ไฟล์:** `src/agent/browser-cdp-connection.ts`, `src/agent/browser-frame-and-snapshot.ts`, `src/gateway/tools/browser.ts`
  - **งาน:** รองรับ Chrome WebMCP CDP Domain (`WebMCP.enable`, `toolsAdded`/`toolsRemoved`, `invokeTool`, `cancelInvocation`); แนบ compact tool catalog ไปกับ snapshot พร้อมป้าย `[origin]` / `[cross-origin]` และ guard สำหรับ `consequentialHint`
- [x] **3.2 HTTP-First Saved Flow Replay**
  - **ไฟล์:** `src/agent/browser-recorder.ts`, `src/agent/browser-workflow-runner.ts`
  - **งาน:** ต่อยอด `browser_record` ให้จับ network request ที่สัมพันธ์กับ action เพื่อรองรับ 3-tier replay (Direct HTTP + cookie jar + SSRF guard → in-page `fetch` → browser replay) พร้อม response-shape drift check และ `--allow-write` consent guard
- [x] **3.3 Auto-Judge & Cluster-Synced Site Gotchas**
  - **ไฟล์:** `src/agent/browser-workflow-runner.ts`, เชื่อมต่อระบบ Nomsod Cluster Memory
  - **งาน:** บันทึก site-specific gotchas (เช่น anti-bot trigger, cookie banner selector, login quirk) ลง cluster-synced memory เพื่อให้เอเจนต์ทุกเครื่อง (`Undie`, `mac`, ฯลฯ) เรียนรู้ร่วมกันและไม่ติดกับดักเดิมซ้ำ

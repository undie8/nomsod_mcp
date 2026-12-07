# TASK-20261208-oauth-csp-redirect-and-neutral-client: Fix Chromium CSP form-action 302 block and neutralize OAuth client branding

- Status: Completed
- Area: gateway
- Tags: oauth, csp, chromium, tray, ai-client
- Summary: Fix CSP form-action 'self' blocking 302 OAuth redirects in Chromium, disable Owner key password-manager autofill, add CSRF failure sub-reasons, and switch default client branding from Gemini Enterprise to neutral nomsod-mcp
- Owner: single-agent
- Scope: src/gateway/oauth-store.ts, src/gateway/oauth.ts, scripts/windows/NomsodMcpControl.cs, tests/oauth-confidential.test.ts
- Excluded: Pre-existing dirty working tree files (scripts/macos/install.sh, scripts/windows/build-control.ps1, scripts/windows/install.ps1, scripts/windows/watchdog.ps1, src/agent/gateway-routing.ts, src/agent/main.ts, tests/gateway-routing.test.ts, tests/script-safety.test.ts)

## 1. Goal and acceptance
- `CONSENT_CSP` allows `form-action 'self' https: http://localhost:* http://127.0.0.1:*` so Chromium follows 302 OAuth redirects after `POST /oauth/authorize`.
- Owner key input uses `autocomplete="off" data-lpignore="true" data-1p-ignore="true"` so Chrome password manager does not autofill unrelated credentials.
- Default OAuth client ID becomes `nomsod-mcp` (name `Nomsod MCP`), with full backward compatibility for `gemini-enterprise` and `NOMSOD_OAUTH_*` / `NOMSOD_GEMINI_*` env vars, plus unchanged `"nomsod-gemini-client-secret-v1"` HMAC secret derivation.
- Trusted AI client redirects allow Google/Gemini, OpenAI/ChatGPT, Anthropic/Claude, and loopback HTTP, while still rejecting untrusted domains.
- Windows Tray (`scripts/windows/NomsodMcpControl.cs`) displays neutral `MCP OAuth Configuration` / `Copy OAuth Config` / `nomsod-mcp`.
- Acceptance: `npm run typecheck`, `npm run build`, `npm test`, `csc.exe` C# 5 compile, and real headless Chromium E2E test confirming 302 redirect with zero CSP errors.

## 2. Findings & Context Discoveries
- Chromium headless probe against `form-action 'self'` reproduced exact failure: `POST` succeeded once on server (burning CSRF token and returning `302`), while Chromium blocked the redirect (`Sending form data to '...' violates ... "form-action 'self'"`), leaving the user on the page so the next click submitted the burned CSRF token and hit `403`.
- Mac `supervisor.log` showed `invalid_client_secret` on `refresh_token` due to stale secret configured on client.

## 3. Slices
- [x] Slice 1: Update `src/gateway/oauth-store.ts` neutral env/client defaults, `gemini-enterprise` alias, and `consumeCsrfTokenDetailed`
- [x] Slice 2: Update `src/gateway/oauth.ts` `CONSENT_CSP`, `isTrustedAiClientRedirect`, `autocomplete="off"`, and CSRF detail logging
- [x] Slice 3: Update `scripts/windows/NomsodMcpControl.cs` neutral OAuth labels and env precedence
- [x] Slice 4: Update/add tests in `tests/oauth-confidential.test.ts` and run full verification including real Chromium E2E

## 4. Verification
- Check: `npm run typecheck` -> exit 0, 0 errors.
- Check: `npm run build` -> exit 0, 0 errors.
- Check: `npx vitest run tests/oauth-confidential.test.ts tests/mcp-annotations.test.ts` -> 2 test files passed, 22/22 tests passed.
- Check: `npm test` -> 37 test files passed, 225/225 tests passed.
- Check: `csc.exe` C# 5 compile of `scripts/windows/NomsodMcpControl.cs` -> exit 0, temp binary cleaned up.
- Check: Real headless Chromium E2E against built `dist/gateway/oauth.js` -> Enter key on `owner_key` navigated to `http://127.0.0.1:<port>/cb?code=nac2...&state=e2e-enter`, click Authorize navigated to `https://oauth-redirect.googleusercontent.com/r/e2e-app?code=nac2...&state=e2e-https`, 0 CSP `form-action` errors.
- Review: Self-review (single-agent mode 1).

## 5. Completion
- Completed all fixes and verified end-to-end in real Chromium and Vitest; committed scoped files, bumped release `v0.4.52` on `main`, pushed to `origin/main`, and deployed cleanly via detached worktree (preserving pre-existing unrelated dirty working-tree files untouched).

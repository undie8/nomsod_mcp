# TASK-20261208-oauth-consent-and-gemini-secret-tray: Fix OAuth consent UX/CSRF retry and Windows Tray Gemini client_secret derivation

- Status: Completed
- Area: gateway
- Tags: oauth, csrf, tray, gemini-enterprise
- Summary: Fix /oauth/authorize Enter-key Deny bug, owner_key trim, retryable 401/403 consent form, OAuth diagnostics, and Windows Tray cluster-derived Gemini client_secret
- Owner: single-agent
- Scope: src/gateway/oauth.ts, scripts/windows/NomsodMcpControl.cs, tests/oauth-confidential.test.ts
- Excluded: Pre-existing dirty working tree files (scripts/macos/install.sh, scripts/windows/build-control.ps1, scripts/windows/install.ps1, scripts/windows/watchdog.ps1, src/agent/gateway-routing.ts, src/agent/main.ts, tests/gateway-routing.test.ts, tests/script-safety.test.ts)

## 1. Goal and acceptance
- Pressing Enter in `/oauth/authorize` submits `approve` instead of `deny`, while preserving visual button order (`Deny` left, `Authorize` right).
- `owner_key` input is trimmed before comparison; invalid key (401) and expired/reused CSRF (403) re-render the consent form with a fresh `csrf_token` and clear error message when `client_id` + `redirect_uri` are valid (preserving rate-limit 429 and invalid-client 403 dead-end).
- Windows Tray (`scripts/windows/NomsodMcpControl.cs`) `GetGeminiClientSecret()` matches `src/gateway/oauth-store.ts` cluster-derived HMAC secret when `NOMSOD_CLUSTER_KEY` / `NOMSOD_PAIRING_TOKEN` is set.
- Acceptance checks: `npm run typecheck`, `npm run build`, `npx vitest run tests/oauth-confidential.test.ts tests/mcp-annotations.test.ts`, `npm test`, `csc.exe` C# 5 compile check, and C# vs Node secret derivation parity check.

## 2. Findings & Context Discoveries
- Live probes confirmed `NOMSOD_CLUSTER_KEY` and `NOMSOD_OWNER_KEY` match identically across Undie and Mac, and stateless `ncs1.*` CSRF tokens work cross-node.
- `src/gateway/oauth.ts`: `Deny` button appeared before `Authorize` in DOM order, causing Enter inside `owner_key` input to submit `decision=deny` and burn the CSRF token; `owner_key` was not trimmed; 401/403 returned dead-end text instructing the user to go back, which re-submitted the burned CSRF token.
- `scripts/windows/NomsodMcpControl.cs`: `GetGeminiClientSecret()` read stale `data/gemini-client.secret` instead of deriving `ngs_` from `HMAC-SHA256(clusterKey, "nomsod-gemini-client-secret-v1")` as introduced in `src/gateway/oauth-store.ts` (v0.4.48).

## 3. Slices
- [x] Slice 1: Fix `src/gateway/oauth.ts` consent rendering, Enter-key button order, `owner_key` trim, retryable 401/403 form, and rejection warnings
- [x] Slice 2: Update `scripts/windows/NomsodMcpControl.cs` `GetGeminiClientSecret()` to derive cluster Gemini secret in C# 5
- [x] Slice 3: Add regression tests in `tests/oauth-confidential.test.ts` and run full verification

## 4. Verification
- Check: `npm run typecheck` -> exit 0, 0 errors.
- Check: `npm run build` -> exit 0, 0 errors.
- Check: `npx vitest run tests/oauth-confidential.test.ts tests/mcp-annotations.test.ts` -> 2 test files passed, 19/19 tests passed.
- Check: `npm test` -> 37 test files passed, 222/222 tests passed.
- Check: `csc.exe` C# 5 compile of `scripts/windows/NomsodMcpControl.cs` -> exit 0, temp binary cleaned up.
- Check: C# vs Node `Gemini client_secret` derivation parity -> `explicitMatch=True`, `pairingMatch=True`.
- Review: Self-review (single-agent mode 1).

## 5. Completion
- Completed all scoped code fixes, regression tests, TypeScript/Vitest checks, C# compile check, and derivation parity check.
- Committed scoped task files and bumped release `v0.4.51` on `main`, pushed to `origin/main`, and deployed cleanly via detached worktree (preserving pre-existing unrelated dirty working-tree files untouched).
- Operational note after deployment: Gemini Enterprise needs `รหัสลับไคลเอนต์` updated once to the cluster-derived `ngs_...` shown in Tray (or set `NOMSOD_GEMINI_CLIENT_SECRET` in `.env` on both Undie and Mac to keep the legacy secret).

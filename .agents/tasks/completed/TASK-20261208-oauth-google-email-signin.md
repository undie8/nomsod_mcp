# TASK-20261208-oauth-google-email-signin: Add stateless Google Email (openid email) sign-in to OAuth approval

- Status: Completed
- Area: gateway
- Tags: oauth, google-oidc, security, csrf, login-csrf
- Summary: Add optional stateless Google Email (openid email) sign-in with Login-CSRF browser binding, owner email allowlist, and Owner key fallback
- Owner: single-agent
- Scope: src/gateway/oauth-store.ts, src/gateway/oauth.ts, src/supervisor/main.ts, .env.example, tests/oauth-confidential.test.ts
- Excluded: Pre-existing dirty working tree files (scripts/macos/install.sh, scripts/windows/build-control.ps1, scripts/windows/install.ps1, scripts/windows/watchdog.ps1, src/agent/gateway-routing.ts, src/agent/main.ts, tests/gateway-routing.test.ts, tests/script-safety.test.ts)

## 1. Goal and acceptance
- When `NOMSOD_GOOGLE_AUTH_CLIENT_ID`, `NOMSOD_GOOGLE_AUTH_CLIENT_SECRET`, and `NOMSOD_OWNER_EMAILS` are configured, `/oauth/authorize` offers `Continue with Google` as primary approval while preserving `Owner key` fallback.
- `POST /oauth/google/start` verifies CSRF, sets `HttpOnly; SameSite=Lax` browser-binding cookie `nomsod_gauth`, and redirects to Google OIDC (`openid email`, `prompt=select_account`, `login_hint` if single email) with stateless `ngo1.*` state.
- `GET /oauth/google/callback` verifies state + browser cookie + exchanges code via Node `fetch` + verifies `iss`, `aud`, `exp`, `nonce`, `email_verified === true`, and `email` in `NOMSOD_OWNER_EMAILS`, discards Google tokens without disk persistence, and issues `nac2.*` code.
- Disabled cleanly (404 on `/oauth/google/*`, unchanged consent form) when env vars are unset or partial.
- Acceptance: `npm run typecheck`, `npm run build`, `npm test`, and headless Chromium E2E verifying `POST /oauth/google/start` -> `302 https://accounts.google.com/...` with 0 CSP errors.

## 2. Findings & Context Discoveries
- Gateway nodes (Undie & Mac) share `NOMSOD_CLUSTER_KEY`, so signing `ngo1.*` state with `signClusterToken` allows `/oauth/google/start` and `/oauth/google/callback` to work seamlessly across nodes without shared disk state.

## 3. Slices
- [x] Slice 1: Add `GoogleAuthStateRecord`, `issueGoogleAuthState`, and `consumeGoogleAuthState` in `src/gateway/oauth-store.ts`
- [x] Slice 2: Implement `resolveGoogleAuthConfig`, consent UI update, `POST /oauth/google/start`, and `GET /oauth/google/callback` in `src/gateway/oauth.ts`
- [x] Slice 3: Wire `resolveGoogleAuthConfig()` in `src/supervisor/main.ts` and document env vars in `.env.example`
- [x] Slice 4: Add comprehensive unit/cross-node/security tests in `tests/oauth-confidential.test.ts`, run Chromium E2E, and verify full suite

## 4. Verification
- Check: `npm run typecheck` -> exit 0, 0 errors.
- Check: `npm run build` -> exit 0, 0 errors.
- Check: `npx vitest run tests/oauth-confidential.test.ts tests/mcp-annotations.test.ts` -> 2 test files passed, 25/25 tests passed.
- Check: `npm test` -> 38 test files passed, 237/237 tests passed.
- Check: Real headless Chromium E2E against built `dist/gateway/oauth.js` -> clicked `Continue with Google`, followed `302` to `https://accounts.google.com/o/oauth2/v2/auth`, handled callback, delivered `code=nac2.` to client `/cb`, `cspErrors: []`.
- Review: Self-review (single-agent mode 1).

## 5. Completion
- Completed stateless Google Email (`openid email`) sign-in feature with Login-CSRF browser binding, cross-node `ngo1.*` state, Owner key fallback, and full unit + Chromium E2E verification.
- Configured live `NOMSOD_GOOGLE_AUTH_CLIENT_ID`, `NOMSOD_GOOGLE_AUTH_CLIENT_SECRET`, and `NOMSOD_OWNER_EMAILS=gunnctm@gmail.com` identically on Undie and Mac `.env`, committed & bumped release `v0.4.54` on `main`, pushed to `origin/main`, and deployed to both nodes.

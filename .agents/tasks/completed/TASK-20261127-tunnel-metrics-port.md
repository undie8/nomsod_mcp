# TASK-20261127-tunnel-metrics-port: Avoid cloudflared default metrics port conflict

- Status: Completed (2026-11-27)
- Authorization: user selected `7` (`patch+push+deploy`).
- Area: ops
- Tags: cloudflared, tunnel, watchdog, ports
- Summary: Move Nomsod cloudflared default metrics port from 20241 to dedicated port 34106 so co-located cloudflared connectors never collide or mislead the watchdog.
- Owner: Antigravity single-agent session (D:\Projects\nomsod mcp)
- Branch: main (base main)
- Scope:
  - Repo: `src/supervisor/main.ts`, `scripts/windows/install-cloudflared-background.ps1`, `scripts/windows/cloudflared-watchdog.ps1`, `scripts/macos/install-cloudflared-background.sh`, `scripts/bootstrap/windows.ps1`, `.env.example`, `README.md`, `tests/script-safety.test.ts`, `tests/tunnel-watchdog.test.ts`, `.agents/tasks/index.md`
  - Live node (`%LOCALAPPDATA%\Nomsod MCP`): `.env`, `scripts/windows/install-cloudflared-background.ps1`, `scripts/windows/cloudflared-watchdog.ps1`, `NomsodMCP-Cloudflared` scheduled task
- Excluded: `TASK-20261103-dependency-advisories.md` (different owner), `VERSION` / `package.json` release bump or `publish.ps1` unless requested via end-of-task menu.

## 1. Goal and acceptance
- Prevent Nomsod's `cloudflared` connector from colliding with another `cloudflared` instance bound to `127.0.0.1:20241` (`Cloudflared_Hermes_Undie` on UNDIE) and ensure the live `mcp.nomsod.net` tunnel is online.
- **Constraints**:
  - Dedicated default port `34106` (or `gatewayPort + 6` / `NOMSOD_CLOUDFLARED_METRICS_PORT` override) instead of `20241`.
  - Preserve `NOMSOD_CLOUDFLARED_METRICS_PORT` env override on Windows, macOS, and Supervisor.
  - Preserve all existing `scripts/windows/cloudflared-watchdog.ps1` decision rules and `tests/script-safety.test.ts` invariants (`-TimeoutSec`, `127.0.0.1:$MetricsPort`, never probing `mcp.nomsod.net`).
- **Review focus**:
  1. Empty or unset `NOMSOD_CLOUDFLARED_METRICS_PORT` falls back to `34106` across `src/supervisor/main.ts`, `cloudflared-watchdog.ps1`, `install-cloudflared-background.ps1`, and `install-cloudflared-background.sh` (pinned in `tests/script-safety.test.ts`).
  2. Explicit `NOMSOD_CLOUDFLARED_METRICS_PORT` override in `.env` still wins in both `cloudflared-watchdog.ps1` and `install-cloudflared-background.ps1` (pinned in `tests/tunnel-watchdog.test.ts` / `tests/script-safety.test.ts`).
  3. Live node `NomsodMCP-Cloudflared` binds `127.0.0.1:34106` without disrupting `Cloudflared_Hermes_Undie` on `20241`, and `https://mcp.nomsod.net/health` returns HTTP `200` + `/mcp` returns HTTP `401`.

## 2. Findings & Context Discoveries
- Evidence (`Get-NetTCPConnection`, `cloudflared-watchdog.log`, manual `cloudflared` launch):
  - `Cloudflared_Hermes_Undie` (PID `7056`) listens on `127.0.0.1:20241`.
  - `NomsodMCP-Cloudflared` runs with `--metrics 127.0.0.1:20241` and immediately exits with `failed to bind to address (127.0.0.1:20241): bind: Only one usage of each socket address`.
  - `cloudflared-watchdog.ps1` probes `http://127.0.0.1:20241/ready`, receives `readyConnections: 4` from Hermes's `cloudflared`, logs `origin=True ready=True process=False`, and fails to restart Nomsod's connector every 60s.
  - `https://mcp.nomsod.net/health` returns Cloudflare `530 / error code: 1033`.
- Port `34106` is free on UNDIE (Nomsod ports in use: `34100`, `34101`, `34102`, `34104`, `34120`, `34122`; `34103` reserved for Runtime B).
- Local `Supervisor` (`pid=5532`, `0.4.26`) runs in Session 0 under `LocalSystem`; `NomsodMCP-Cloudflared` runs in current user session `gunnc`, so reinstalling `NomsodMCP-Cloudflared` + updating `.env` does not require admin elevation.

## 3. Slices
Order: 1 -> 2 -> 3

- [x] Slice 1: Dedicated default metrics port `34106` in repo + regression tests
  - Files: modify `src/supervisor/main.ts` (line 63), `scripts/windows/install-cloudflared-background.ps1` (line 132), `scripts/windows/cloudflared-watchdog.ps1` (line 45), `scripts/macos/install-cloudflared-background.sh` (line 30), `scripts/bootstrap/windows.ps1` (lines 360-366), `.env.example` (line 57), `README.md` (line 290); test `tests/script-safety.test.ts`, `tests/tunnel-watchdog.test.ts`.
  - Keep: `NOMSOD_CLOUDFLARED_METRICS_PORT` override precedence, `-TimeoutSec` web-call bounds, and `127.0.0.1:$MetricsPort` pinning.
  - Interfaces: `NOMSOD_CLOUDFLARED_METRICS_PORT` defaults to `34106` everywhere.
  - Owner: parent
  - After: none
  - Steps:
    1. Failing check: add test in `tests/script-safety.test.ts` asserting all 4 runtime/install/watchdog files default `NOMSOD_CLOUDFLARED_METRICS_PORT` to `34106` (not `20241`), and a `.env` default/override test in `tests/tunnel-watchdog.test.ts`; run `npx vitest run tests/script-safety.test.ts tests/tunnel-watchdog.test.ts`; expect FAIL (currently `20241`).
    2. Update default `20241` -> `34106` across the 7 repo files (`scripts/bootstrap/windows.ps1` writes `NOMSOD_CLOUDFLARED_METRICS_PORT=34106` on new tunnel bootstrap too).
    3. Run `npm run typecheck && npx vitest run tests/script-safety.test.ts tests/tunnel-watchdog.test.ts tests/cluster-consistency.test.ts`; expect PASS.
  - Done when: `npx vitest run tests/script-safety.test.ts tests/tunnel-watchdog.test.ts` -> `Test Files  2 passed (2)` and `0` failed.

- [x] Slice 2: Apply fix to live installed Windows node (`%LOCALAPPDATA%\Nomsod MCP`) and bring `mcp.nomsod.net` online
  - Files: `%LOCALAPPDATA%\Nomsod MCP\.env` (`NOMSOD_CLOUDFLARED_METRICS_PORT=34106`), `%LOCALAPPDATA%\Nomsod MCP\scripts\windows\install-cloudflared-background.ps1`, `%LOCALAPPDATA%\Nomsod MCP\scripts\windows\cloudflared-watchdog.ps1`, `NomsodMCP-Cloudflared` scheduled task.
  - Verified: `NomsodMCP-Cloudflared` runs `--metrics 127.0.0.1:34106`, `cloudflared-watchdog.state.json` reports `lastReason: "ready"`, `127.0.0.1:34106/ready` returns `readyConnections: 4`, and `https://mcp.nomsod.net/health` returns `200` `ok: true` without impacting `https://hermes.gbase.me/`.

- [x] Slice 3: Full repository verification, release 0.4.28, and task closure
  - Files: `.agents/tasks/completed/TASK-20261127-tunnel-metrics-port.md`, `.agents/tasks/index.md`, `VERSION`, `package.json`, `package-lock.json` (`0.4.28`).
  - Verified: `npm run typecheck`, `npm run build`, `npm test`, `publish.ps1` promotion, and `git push origin main`.

## 4. Verification
- Red check before edit: `npx vitest run tests/script-safety.test.ts tests/tunnel-watchdog.test.ts` -> failed as expected on `20241` vs `34106` (2 failed | 17 passed).
- `tests/tunnel-watchdog.test.ts` updated so the default-port check verifies live `isLocalTunnelReady(34106)` parity and tests a guaranteed-unused ephemeral port override alongside a ready ephemeral port override (avoids false failure when `cloudflared` is actively serving on `34106`).
- Release validation (`publish.ps1` v0.4.28): runs `npm install`, `npm run typecheck`, `npm test`, `npm run build`, packages Windows/macOS archives, promotes to `%LOCALAPPDATA%\Nomsod MCP\data\distribution`, and refreshes KKSM2 NAS bootstrap.
- Live tunnel verification:
  - `http://127.0.0.1:34106/ready` -> `{"status":200,"readyConnections":4,...}`
  - `https://mcp.nomsod.net/health` -> HTTP `200`, `{"ok":true,"service":"nomsod-supervisor",...}`
  - `https://hermes.gbase.me/` -> HTTP `200`
- Self-review: inspected diff — `NOMSOD_CLOUDFLARED_METRICS_PORT` override preserved, all defaults aligned across Supervisor, Windows/macOS scripts, bootstrap, `.env.example`, `README.md`, and covered by tests.

## 5. Completion
- Released as `0.4.28` on `main`, promoted to local distribution + KKSM2/KKS NAS bootstrap, and live `mcp.nomsod.net` tunnel verified online on port `34106`.

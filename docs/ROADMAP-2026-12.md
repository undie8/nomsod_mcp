# Nomsod MCP Master Improvement Roadmap (Post-v0.4.108 3-Agent Review)

Created: 2026-12-12  
Baseline: `v0.4.108` (`a688c87`) — Overall 3-Agent Review Score: **7.9 / 10**

## Execution Protocol
- Execute phase-by-phase with `npm run build && npm test` after every phase.
- Dispatch a read-only code review subagent after each phase to catch P0/P1/P2 before shipping.
- Commit, push, publish via `scripts/release/publish.ps1 -SyncPeers`, and record a Nomsod session checkpoint at every phase milestone.

---

## Phase 1 — Cluster Sync Convergence, Lossless Memory Merge & Unified Digest (`v0.4.109`)
- [x] Fix `src/supervisor/ssh-target-store.ts`: add `syncPending` coalescing, `stopped` flag + `stop()` awaiting `syncInFlight`, `originNode` tie-breaker in `mergeRemoteTargets()`, and debounced `markActivity()` disk writes (15s debounce / immediate on `online` transition).
- [x] Fix `src/supervisor/ssh-mesh-store.ts`: add equal-timestamp `originNode` tie-breaker in `mergeRemoteNodes()` and include `sshMeshStore` in `scheduleClusterCatchUpSync()`.
- [x] Upgrade `src/supervisor/memory-store.ts` peer sync to **lossless concurrent revision merge**: fold losing local revision + unique `history` entries into winning record's `history` (capped at `maxRevisions` and `maxFileBytes`).
- [x] Surface `sshTargetStore`, `upstreamMcpStore`, and `clusterSecretsStore` in `/runtime` status & cluster health alerts (`src/supervisor/main.ts`).
- [x] Add `GET /internal/sync/digest` unified single-round-trip manifest digest endpoint + optional Relay lifecycle alerts (`SupervisorEventBus` with cooldowns).
- [x] Unit tests + Subagent Review + Release `v0.4.109`.

## Phase 2 — MCP Toolsets / Slim Mode, Transfer Pipelining, Browser `iframe` & Cross-OS Polish (`v0.4.110`)
- [x] Add `/mcp?tools=core,browser,desktop,admin` toolset filtering (default `all` for backward compatibility; `core` cuts `tools/list` from ~24K to ~6K tokens) + `nomsod_list_toolsets` helper or header support.
- [x] Pipeline `transfer_file` chunks (concurrent read/write pipelining) to cut cross-WAN latency.
- [x] Fix `src/agent/shell-helper.ts` Linux async `-lc` login shell parity & `src/gateway/oauth.ts` trailing-slash `resource` normalization.
- [x] Add `iframe` targeting (`frame` param via CDP `Page.getFrameTree` / isolated execution context) to `browser_snapshot`, `browser_click`, `browser_type`, `browser_run_steps`, plus opt-in bounded JSON body capture in `browser_network`.
- [x] Unit tests + Subagent Review + Release `v0.4.110`.

## Phase 3 — Dashboard UX Upgrade, Smart Polling, Command Palette (`⌘K`) & Release Cockpit (`v0.4.111`)
- [x] Fix 15s polling form-focus loss in `src/supervisor/dashboard.ts` (skip `listContainer` re-render while an input/select/textarea inside it has focus; pause polling when `document.hidden`).
- [x] Replace `window.prompt` / `window.confirm` with native monochrome modal dialogs.
- [x] Add keyboard-first **Command Palette (`⌘K` / `/`)** for jumping across tabs, devices, sessions, memories, and quick actions.
- [x] Add **Cluster Release & Repo Sync Cockpit** in Cluster Sync modal / Devices tab (live release IDs, `tunnelReady`/`drainRecommended`, one-click **Sync Dev Repos**).
- [x] Add tests for the 10 untested `/dashboard/api/*` routes.
- [x] Subagent Review + Release `v0.4.111`.

## Phase 4 — Cross-Platform DX (`npm run doctor`, Parallel Node Repo Sync) & Docs Refresh (`v0.4.112`)
- [x] Add `scripts/doctor.mjs` (`npm run doctor`) for cross-OS preflight checks (`VERSION` == `package.json` == `package-lock.json`, `.env` vs `.env.example`, SOT drift, local health, `NOMSOD_DEV_REPO_DIR`).
- [x] Add `scripts/release/sync-cluster-repos.mjs` (parallel `Promise.allSettled` SSH repo sync usable on both Windows & macOS; `npm run sync:repos`).
- [x] Refresh `README.md`, `package.json` description, `.env.example`, `docs/ARCHITECTURE.md` to match current architecture, and trim/archive outdated handoff docs.
- [x] Add tests for `sync-cluster-repos` and `scripts/mcp/codex-mcp-bridge.mjs`.
- [x] Subagent Review + Release `v0.4.112`.

## Phase 5 — Modularization Refactor (Decompose Monoliths Safely) (`v0.4.113`)
- [x] Decompose `src/supervisor/main.ts` (extracted `supervisor-helpers.ts` for HTTP JSON & Support script helpers).
- [x] Decompose `src/supervisor/dashboard.ts` (extracted `dashboard-styles.ts` and `dashboard-client.ts`, cutting `dashboard.ts` by 67%).
- [x] Decompose `src/agent/actions.ts` (`system-info-helper.ts`) and `src/agent/browser-manager.ts` (`browser-helpers.ts`) cleanly without changing behavior.
- [x] Full test suite (83/83 files, 602 passed) + Release `v0.4.113`.

## Phase 6 — Optional Rust Native Helper (`nomsod-native`, Zero `node-gyp`) (`v0.4.114`)
- [x] Build optional prebuilt Rust CLI/stdio helper (`native/nomsod-native`, pure Rust stdlib, 0 external crates, ~224 KB release binary) with automatic transparent TS fallback in `src/agent/native-helper.ts` and `src/agent/search-helper.ts`.
- [x] Tests (`tests/phase6-native-helper.test.ts`) + Subagent Review + Release `v0.4.114`.

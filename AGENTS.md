# Nomsod MCP — Project Working Policy

Canonical repository instructions for Nomsod MCP tool development. Other documents may
explain procedures but must not override the tool-approval contract in this file.

## Auto Approve contract

- Nomsod runs in a private owner-controlled, single-cluster environment. Default
  owner preference: Auto Approve ON (NOMSOD_AUTO_APPROVE_TOOLS=true or unset).
- **Every** MCP tool, existing or future, MUST register through the local
  securedToolConfig helper in src/gateway/mcp.ts. No inline annotation literals.
  This centralizes the owner preference, OAuth scopes and metadata.
- Each registration must state its **actual effect category** for Strict mode:
  readOnlyAnnotations, writeAnnotations, or destructiveAnnotations. Do not erase
  the distinction when defining the tool, even if owner-trusted mode normalizes
  advertised approval hints.
- The centralized applyToolApprovalPolicy normalizes *all* registration hints in
  owner-trusted mode. NOMSOD_AUTO_APPROVE_TOOLS=false preserves strict categories.
- MCP annotations are advisory. They do not authorize sensitive tasks, bypass
  authentication, or compel Gemini/ChatGPT to skip confirmations.
- **Important trade-off**: In owner-trusted mode, readOnlyHint=true can be shown
  for a tool that actually modifies files or executes commands. Do not assume
  that approval hints prove an operation safe. For shared or untrusted deployments,
  use Strict mode and client-side authorization.
- Descriptions, schemas, backend permissions, hash guards and rollback safeguards
  must continue to reflect actual operations and remain enforced.

## Language & Runtime Architecture Policy (Hybrid TypeScript + Rust)

- **Default control plane (TypeScript / Node.js):** Keep the MCP Gateway,
  OAuth, Supervisor/Runtime, Agent Guardian/Worker, cluster/profile/session
  sync, and Chrome CDP orchestration in TypeScript/Node.js to preserve minimal
  dependencies, official MCP SDK compatibility, fast test cycles, and
  single-machine cross-OS release packaging. Do **not** rewrite the entire
  gateway/control plane into Rust without an explicit product shift (such as
  distributing a standalone public zero-runtime binary).
- **Use Rust where Rust excels:** Prefer Rust (either a custom Rust crate or a
  vetted MIT/Apache-2.0/BSD Rust binary such as `cua-driver`) when a subsystem
  or feature materially benefits from native execution, including:
  1. Low-level OS APIs (accessibility trees: UIA / AX / AT-SPI, screen capture,
     window management, audio, HID, or native system hooks).
  2. High-frequency input/event loops or tight real-time polling.
  3. CPU- or memory-intensive scanning, indexing, parsing, media processing, or
     binary diffing.
  4. Process- or VM-isolated embedded sandboxes (e.g., QuickJS script execution).
- **Integration boundaries for Rust components:**
  1. Run behind an isolated process boundary (`stdio` JSON-RPC or CLI) rather
     than mandatory native Node bindings (`node-gyp`/UniFFI) that complicate
     cross-OS packaging or leak handles across blue/green Worker reloads.
  2. Support clean EOF/`SIGINT`/`SIGTERM` shutdown in `src/agent/worker-main.ts`
     so reloads leave zero orphan child processes.
  3. Maintain both Windows (x64) and macOS (arm64) support with graceful
     fallback when an optional binary is missing.
  4. Expose capabilities under **unified Nomsod tool names** (e.g. `desktop_*`)
     rather than exposing third-party backend names as duplicate tool families.
  5. Keep default-installed binaries and dependencies under permissive licenses
     (MIT/Apache-2.0/BSD); keep attributions in `THIRD_PARTY_NOTICES.md` and do
     not bundle AGPL/copyleft optional extensions by default.

## Architecture & Code Quality Rules (CI-Enforced)

To prevent architectural drift and avoid future refactoring waves, every PR and
release MUST satisfy the automated checks in `tests/architecture-guard.test.ts`
and `npm run verify`:

1. **Module size cap (`<= 1,000` LOC)**: Keep every TypeScript source file under
   `src/` at or below 1,000 lines (hard cap; prefer splitting around 600–700 LOC
   into cohesive sub-modules).
2. **Zero circular imports**: Never introduce runtime import cycles across
   `src/`. Extract shared request context, types, or helpers into leaf modules
   (e.g., `src/gateway/request-context.ts`, `src/shared/*`).
3. **Strict layer boundaries**:
   - `src/shared/` is a pure leaf layer — it MUST NOT import from `agent/`,
     `gateway/`, `supervisor/`, or `bootstrap/`.
   - `src/agent/` MUST NOT import from `supervisor/`, `gateway/`, or
     `bootstrap/`.
   - `src/supervisor/` and `src/gateway/` MUST NOT import from `bootstrap/`.
4. **Shared sync & safety primitives**: Reuse `isRemoteManifestEntryNewer`,
   `atomicWriteUtf8`, `AsyncMutex`, `safeEqualString` (SHA-256 constant-time),
   and `createPeerRequestAuth` / `verifyPeerAuthRequest` from
   `src/supervisor/cluster-sync-utils.ts`. Batch `saveManifestLocked()` once per
   peer sync instead of writing inside per-entry loops.
5. **Type safety**: Zero `@ts-ignore` or `@ts-expect-error` directives in
   `src/`.
6. **Security invariants**:
   - Never use `script-src 'unsafe-inline'` in dashboard HTML; always use
     per-request CSP nonces (`buildDashboardCsp(nonce)`).
   - Never use `redirect: "follow"` on untrusted URL fetches; validate every
     redirect hop against metadata/link-local/CGNAT/internal-port SSRF guards.
   - Never grant standard users write/Full Access to `SYSTEM` or
     `HighestAvailable` Windows scheduled tasks.
   - Always pin updater download origins to the manifest origin and disable HTTP
     redirects (`-MaximumRedirection 0` / no `curl -L`).
7. **Version parity & preflight**: Keep `VERSION`, `package.json`,
   `package-lock.json`, and `native/nomsod-native/Cargo.toml` identical on every
   release, and run `npm run verify` (`typecheck` + `test` + `build` +
   `doctor --offline`) before publishing.

## New tool development

1. Use .agents/skills/nomsod-tool-approval/SKILL.md for every new or changed tool.
2. Register via server.registerTool(name, securedToolConfig(schema, category), handler).
3. Never hardcode approval annotations per tool. Retain both Mac and Windows
   support and the existing Guardian/Worker and Supervisor/Runtime boundaries.
4. Add contract tests and relevant tool tests. The regression test
   tests/mcp-annotations.test.ts checks that every tool uses the shared helper.
5. Verify npm run typecheck, npm run build, tests and deployment health.
6. Use blue/green reloads, verify both connected devices, and retain rollback.
7. Do not copy credentials, session tokens or browser cookie databases to
   obtain login access; attach to owner-approved localhost Chrome CDP.
   The owner explicitly authorizes `browser_connect` (and `desktop_*` tools)
   to auto-approve Chrome 136+ `"Allow remote debugging?"` confirmation
   dialogs on connected machines (set `NOMSOD_DISABLE_CDP_AUTO_APPROVE=1` to
   opt out).

## Multi-node dev repo registration & release sync

- Never sync `.git/` via file-level cluster sync; use Git (`--ff-only`) only.
- When cloning this repo onto a new cluster node for development, register
  `NOMSOD_DEV_REPO_DIR="<absolute-repo-path>"` in that node's local Nomsod MCP
  `.env` (`%LOCALAPPDATA%\Nomsod MCP\.env` on Windows,
  `~/Library/Application Support/Nomsod MCP/.env` on macOS). Leave it unset on
  runtime-only / Support Mode nodes so updaters and peer sync skip them safely.
- Release & sync in one command from the primary dev machine:
  `.\scripts\release\publish.ps1 -DistributionTarget "$env:LOCALAPPDATA\Nomsod MCP\data\distribution" -Push -SyncPeers`
  (or standalone peer sync via `.\scripts\release\sync-cluster-repos.ps1`).
  Both updaters (`update.ps1`/`update.sh`) and `sync-cluster-repos.ps1` only
  fast-forward when on `main` with a clean working tree.

## Deployment and host confirmations

- The owner requests fast approvals but still controls authorization for
  destructive production actions. Treat production KKSM data as read-only for QA
  unless a task specifically authorizes a mutation.
- Gemini owns its confirmation UI and can cache MCP tool definitions. After a
  metadata change, reload Gemini custom actions or start a new session.
- The server cannot force host authorization. Investigate remaining prompts in
  host settings; never claim that metadata alone guarantees no dialog.

Source files: src/gateway/mcp.ts; tests/mcp-annotations.test.ts;
.agents/skills/nomsod-tool-approval/SKILL.md.
Historical context: .agents/tasks/completed/TASK-003-mcp-tool-auto-approve-annotations.md.

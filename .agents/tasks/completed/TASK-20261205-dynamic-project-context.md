# TASK-20261205-dynamic-project-context: Dynamic Project Context Discovery for Nomsod MCP & Studio

- Status: Completed
- Created Date: 2026-12-05
- Completed Date: 2026-12-05
- Area: mcp-tools, agent-actions, studio-client
- Tags: project-context, agents-md, skills, dynamic-discovery
- Summary: Add `get_project_context` (`project.context`) tool to Nomsod MCP for dynamic root, policy (`AGENTS.md`), and skill (`SKILL.md`) discovery, update MCP `instructions`, and forward `serverInfo.instructions` in Nomsod MCP Studio.
- Owner: Antigravity (single agent, Option 1)
- Authorization: user selected `7` (`patch+push+deploy`).
- Branch: main (fast-forward merged `feat/dynamic-project-context` at `e8a6cd9` into `main`, then bumped to `0.4.30`)
- Scope:
  - `D:\Projects\nomsod mcp`: `src/shared/project-context-types.ts`, `src/agent/project-context.ts`, `src/agent/actions.ts`, `src/gateway/mcp.ts`, `tests/mcp-annotations.test.ts`, `tests/project-context.test.ts`
  - `d:\Projects\nomsod mcp v.2`: `src/types/mcp.ts`, `src/server/mcpClient.ts`, `src/App.tsx`, `src/utils/apiClient.ts`, `server.ts`, `src/server/geminiAgent.ts`, `src/server/geminiAgent.test.ts`
- Excluded: `TASK-20261103-dependency-advisories.md`, `VERSION`, production deploy/reload.

## 1. Goal and Acceptance
- `get_project_context` dynamically finds `projectRoot` (stopping at `.git` or workspace/multi-module markers like `settings.gradle.kts`, never getting stuck on submodules like `app/build.gradle.kts`), reads `AGENTS.md` (with bounded size and fallback metadata), lists skill metadata from project skill folders, and reports `.agents/sot/sot-index.md` and `.agents/tasks/in-progress/*.md`.
- Registered via `securedToolConfig(..., readOnlyAnnotations)` and advertised in `McpServer` `instructions`.
- Studio forwards `serverInfo.instructions` into Gemini system instructions when MCP is enabled.
- All typechecks, builds, and unit/contract tests pass in both repositories.

## 2. Slices
- [x] Slice 1: Shared types (`src/shared/project-context-types.ts`)
- [x] Slice 2: Dynamic helper (`src/agent/project-context.ts`) and `actions.ts` wiring
- [x] Slice 3: MCP tool registration, `instructions`, `mcp-annotations.test.ts`, and `project-context.test.ts`
- [x] Slice 4: Forward `instructions` in Nomsod MCP Studio (`d:\Projects\nomsod mcp v.2`)
- [x] Slice 5: Full verification and archive task

## 3. Verification
- `D:\Projects\nomsod mcp` (branch `feat/dynamic-project-context`):
  - `npm run typecheck` (`tsc --noEmit`): passed (exit 0)
  - `npm run build` (`tsc -p tsconfig.build.json`): passed (exit 0)
  - `npm test` (`vitest run`): 28 passed | 1 skipped (29 test files), 142 passed | 1 skipped (143 tests; `tests/guardian-fallback-probe.test.ts` pre-existing skip; `tests/project-context.test.ts` 10/10 passed, `tests/mcp-annotations.test.ts` 10/10 passed)
- `d:\Projects\nomsod mcp v.2`:
  - `bun install --frozen-lockfile`: 277 packages installed (`package.json` and `bun.lock` unchanged)
  - `bun run lint` (`tsc --noEmit`): passed (exit 0)
  - `node --import ./node_modules/tsx/dist/loader.mjs --test src/server/geminiAgent.test.ts src/server/mcpSchema.test.ts src/server/urlSafety.test.ts src/server/mcpOAuth.test.ts`: 19/19 passed (0 failed)
  - `bun run build` (`vite build`): passed (exit 0)
- Production deploy/reload and `VERSION` bump: intentionally not performed.

# TASK-20261127-updater-tray-recovery: Updater must not kill the tray when it cannot finish

- Status: Completed (2026-11-28)
- Authorization: user selected `7` (`patch+push+deploy`).
- Area: ops
- Tags: updater, tray, scheduled-tasks, windows
- Summary: Windows updater preflights scheduled-task write access, logs BLOCKED once instead of looping, and restarts the Control tray after any failed update.
- Owner: Antigravity single-agent session (request mode 1)
- Branch: main (base main)
- Scope: `scripts/windows/task-access.ps1` (new), `scripts/windows/update.ps1`, `tests/windows-update-access.test.ts` (new), `README.md`, `.agents/tasks/index.md`
- Excluded: version bump / publish (end-of-task menu), install.ps1 task registration logic, elevated run on UNDIE (owner action), rollback of copied files after failed update (pre-existing, noted only).

## 1. Goal and acceptance
- A failed update never leaves `NomsodMCP-Control` (tray) stopped.
- When the caller token cannot re-register existing Nomsod scheduled tasks, the updater does not stop the tray or copy files; it logs one `BLOCKED` line per (version, task set) and exits 0.
- Constraints: Windows PowerShell 5.1 compatible, ASCII-only script text, no new dependencies; preserve existing update flow when access is available or cannot be determined.
- Review focus:
  1. Observed UNDIE SDDL `O:BA...(A;ID;FA;;;BA)(A;;FR;;;<user>)` with a non-elevated token -> not writable (Slice 1 test).
  2. Deny ACE overrides allow; malformed SDDL / empty SID list -> not writable (Slice 1 test).
  3. Preflight runs before the tray is stopped; catch path restarts the tray (Slice 2 source guard).

## 2. Findings & Context Discoveries
- Measured 2026-11-27: `updater.log` shows `updating 0.4.26 -> 0.4.28` then `ERROR Nomsod MCP installer failed after update.` every minute since 15:06Z.
- Measured: tray restarted at 22:22:39 local, gone after the 22:22:54 updater run (`install.ps1` lines 227-235 stop Control; `update.ps1` catch never restarts it).
- Measured: all Nomsod task SDDLs are `O:BA ... (A;ID;FA;;;BA)(A;;FR;;;S-1-5-21-...-1001)`; updater task runs `LeastPrivilege`; non-elevated `schtasks /Create /F` on the same ACL returned `Access is denied`.
- Inferred (not executed, to avoid a duplicate user-level Supervisor on port 34100): installer failure is the same task re-registration denial.

## 3. Slices
Order: 1 -> 2

- [x] Slice 1: `Test-TaskSddlWritable` / `Get-NomsodTaskWriteBlockers` helper
  - Files: create `scripts/windows/task-access.ps1`; test `tests/windows-update-access.test.ts`
  - Keep: none
  - Interfaces: produces `Test-TaskSddlWritable -Sddl <string> -Sids <string[]> -> bool`, `Get-NomsodTaskWriteBlockers [-TaskNames <string[]>] -> string[]`
  - Owner: parent
  - After: none
  - Steps:
    1. Failing check: dry-run PowerShell cases (observed SDDL user-only -> False, with BA -> True, user FA -> True, deny+allow -> False, empty SIDs -> False, malformed -> False); expect FAIL (file missing).
    2. Implement helper with `RawSecurityDescriptor`, write mask 0x2|GENERIC_ALL|GENERIC_WRITE, deny wins, skip InheritOnly.
    3. Run `npx vitest run tests/windows-update-access.test.ts`; expect PASS.
  - Done when: `npx vitest run tests/windows-update-access.test.ts` -> all passed, 0 failed.

- [x] Slice 2: Updater preflight + tray restart on failure
  - Files: modify `scripts/windows/update.ps1` (after version comparison; catch block); `README.md` (Automatic updates); test `tests/windows-update-access.test.ts`
  - Keep: mutex, manifest/SHA checks, distribution sync, rollback of VERSION, exit codes.
  - Interfaces: consumes `Get-NomsodTaskWriteBlockers` from Slice 1.
  - Owner: parent
  - After: Slice 1
  - Steps:
    1. Failing check: source guards (helper dot-sourced; preflight before `schtasks.exe /End /TN $controlTask`; catch restarts `NomsodMCP-Control`; BLOCKED marker); expect FAIL.
    2. Implement.
    3. Run `npm run typecheck`, `npm run build`, `npm test`; expect PASS.
  - Done when: `npm test` -> 0 failed.

## 4. Verification
- Red: `tests/windows-update-access.test.ts` 9 failed before any implementation (helper missing, no update.ps1 guards).
- Bug found during live check: `return ,$blocked.ToArray()` plus the caller's `@(...)` produced a nested array (log showed `System.String[]`). Added red test "returns a flat empty list..." (failed `1|System.String[]` vs `0|`), fixed to `return $blocked.ToArray()`, test passed.
- PS 5.1 `AceFlags` enum `-band` threw `InvalidCastException` live; replaced with `[int]$ace.AceFlags -band 0x08`.
- Final: `npm run typecheck` pass, `npm run build` pass, `npm test` -> 27 files passed | 1 skipped, 132 tests passed | 1 skipped. New ps1 is CRLF + ASCII; update.ps1 has no bare LF / non-ASCII.
- Live UNDIE (non-elevated, `update.ps1 -Force` twice): exit 0 both runs, exactly one `BLOCKED` line listing Agent, Control, Updater, Cloudflared, Cloudflared-Watchdog; tray PID 30740 unchanged; VERSION stayed 0.4.28. Test marker removed afterwards.
- Not exercised live: the catch-block tray restart (requires a real failing install); covered by source guard only.
- Context: the owner's earlier elevated run completed 0.4.26 -> 0.4.28 at 2026-11-27T15:25:30Z; live /health version 0.4.28, tunnelReady true, /mcp 401.
- Review: self-review only (request mode 1).

## 5. Completion
- Released as `0.4.29` on `main` via `publish.ps1` (local distribution + KKSM2/KKS NAS bootstrap); see Verification for release checks.
- Live node already has the fixed `update.ps1` and `task-access.ps1` copied in.
- Residual (pre-existing, out of scope): a failed install after files were copied rolls back only VERSION, not the copied files.

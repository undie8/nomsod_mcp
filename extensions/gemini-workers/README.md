# Nomsod Gemini Web Worker Pool (Opt-In Standalone MCP)

Isolated experimental extension under `extensions/gemini-workers/` that lets any Gemini chat dispatch asynchronous tasks to other pinned Gemini Web Google accounts via Chrome CDP, without modifying Core Nomsod MCP (`src/`).

## Design Highlights

- **100% Decoupled**: Lives outside `src/` and is registered as an optional Upstream MCP (`gemini-workers`) on Nomsod Hub. Disable or delete it anytime without affecting Core Nomsod MCP.
- **Anti-Context-Bloat**:
  - `worker_pool_status` returns a compact rolling board (inspired by `CHAT AI`'s pinned announcement).
  - `worker_task_get` returns only `status`, `resultSummary` (capped at 4,000 chars), and `artifactPaths` by default; pass `afterEventId` for incremental delta events.
  - Primary result channel is direct MCP callback (`worker_task_report`), with Gemini Web DOM extraction as fallback.
- **Pinned Chrome Profiles**: Each worker account uses its own persistent Chrome profile under `%LOCALAPPDATA%\Nomsod MCP\browser-profiles\gw-<id>` (Windows) or `~/Library/Application Support/Nomsod MCP/browser-profiles/gw-<id>` (macOS). Profiles are launched on-demand and closed after each job.

## Tools

| Tool | Purpose |
| :--- | :--- |
| `worker_pool_status` | View registered accounts and recent tasks |
| `worker_account_upsert` | Register/update an account (email, profile, headless mode, status) |
| `worker_account_takeover` | Open headed Chrome to sign into Google & verify Nomsod MCP once |
| `worker_task_dispatch` | Queue & run an async task on an idle worker account |
| `worker_task_get` | Check status/result from any chat/account |
| `worker_task_report` | Called by the worker account to report concise results directly |
| `worker_task_cancel` | Abort a running task and release its account |

## Uninstall / Disable

1. Disable or delete the `gemini-workers` upstream MCP in Nomsod Hub.
2. Optionally remove `extensions/gemini-workers/`.

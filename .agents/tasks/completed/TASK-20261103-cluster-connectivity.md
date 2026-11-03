# TASK-20261103-cluster-connectivity: Stop intermittent MCP disconnects across active-active nodes

- Status: Completed (2026-11-03)
- Authorization: user selected m+7 (merge, patch+push+deploy).
- Area: gateway
- Tags: tunnel, peer, routing, watchdog, reliability
- Summary: Every hub must see every device; self-healing peer listener, hub-probe fallback routing, local-signal tunnel watchdog, timeouts.
- Owner: Claude Code desktop session (D:\Projects), single agent (request mode 1)
- Branch: fix/cluster-connectivity (base main)
- Scope: src/supervisor/*, src/agent/main.ts, src/agent/gateway-routing.ts, src/agent/connection-recovery.ts, src/gateway/agent-hub.ts, src/shared/protocol.ts, scripts/windows/{cloudflared-watchdog,install-cloudflared-background,update,sync-distribution,install}.ps1, scripts/macos/{install-cloudflared-background,update,sync-distribution}.sh, tests/, README.md
- Excluded: gateway-to-gateway tool forwarding, Cloudflare Load Balancing, release/deploy (needs end-of-task menu choice), production KKSM data.

## 1. Goal and acceptance
- Public /health sampled repeatedly reports the same full device set on every node.
- Peer listener appears without restart when Tailscale becomes ready after supervisor start; listen errors never crash the supervisor.
- Agent fallback never stays parked while a hub is unreachable through primary routes, and never self-supersedes.
- Tunnel watchdog acts only on local signals (cloudflared /ready, local origin), with consecutive-failure threshold and backoff.
- No unbounded web calls in updater/sync scripts; scheduled tasks have finite time limits.
- npm run typecheck, npm run build, vitest all pass.

## 2. Findings & Context Discoveries
- Measured 2026-11-03: mcp.nomsod.net alternated between UNDIE (2 devices) and Mac (1 device). Mac 34104 refused.
- Measured on Mac: supervisor pid 801 started 06:38:35 local, 30 s after boot; supervisor.log has no "peer agent endpoint" after 2026-11-02T23:38:51Z start -> peerHost empty at startup (src/supervisor/main.ts:64, 393). Same failure on UNDIE in TASK-017.
- Measured: Mac local /health 0.9 ms; public latency comes from the tunnel path, not the app.
- Agent: shouldParkFallbackGateway parks unknown-hub fallback whenever any primary (incl. loopback) is connected (gateway-routing.ts:39-42); hub id deleted on close, so fallback never re-learns. Incomplete fix from TASK-010.
- AgentHub supersedes a device's previous socket on new hello (agent-hub.ts:126) -> naive "connect when unknown" would loop.
- cloudflared-watchdog.ps1 restarts on one public probe failure; 16 of 20 restarts on 11-02/11-03 had no local evidence.
- update.ps1:51 Invoke-RestMethod without -TimeoutSec hung since 13:03Z; tasks use ExecutionTimeLimit PT0S + IgnoreNew.
- distribution-peers.ts uses execFileSync (3 s per candidate) on request path; agent/main.ts:120 Windows Tailscale paths lose backslashes.
- Immediate ops (user-authorized): killed hung update.ps1 on UNDIE; kickstarted Mac supervisor 14:42Z -> 34104 listening, both nodes report 2 devices.
- Baseline: 77 tests / 21 files passed on branch start.
- Slice 1: src/supervisor/peer-listener.ts reconciles bind every 15 s (NOMSOD_PEER_RECONCILE_MS), backoff 1 s-60 s, drops non-Tailscale/non-loopback remotes, NOMSOD_PEER_HOST=off disables. Public /health exposes peer state without addresses; control /runtime has full status. Public/control server errors now exit explicitly for service restart.
- Slices 3-6: shared async src/shared/tailscale-cli.ts (fixes agent Windows path escapes); proxyPeerFile destroys client response on mid-body stall; ClusterMonitor + drainRecommended (strict-superset peer with ready tunnel, 3 rounds); decideTunnelAction mirrored in cloudflared-watchdog.ps1; cloudflared --metrics 127.0.0.1:20241; -TimeoutSec/--max-time everywhere; Updater PT30M / Watchdog PT10M / Cloudflared watchdog PT5M; Mac update.lock reclaim by pid/age.
- Slice 2: hub sends {type:"hub"} before auth; agent public route waits up to 3 s (NOMSOD_FALLBACK_PROBE_WAIT_MS) and closes 4007 without hello when hub is covered; covered probes re-sample 5 s doubling to 3 min; reset on primary close, peer prune, wake. Found second cause: primary ready cancelled the fallback timer, so the public route was never sampled while a primary was up.

## 3. Slices
- [x] Slice 1: Self-healing peer listener (supervisor) + server error handlers + /health peer state
- [x] Slice 2: Hub announce before hello + agent probe-based fallback routing + sampling backoff
- [x] Slice 3: Async Tailscale discovery (supervisor + agent), Windows path fix, proxyPeerFile stall fix
- [x] Slice 4: Cluster consistency (hubId/deviceSetHash on /health, peer deviceIds, checker)
- [x] Slice 5: Tunnel watchdog on local signals (Windows script + Mac housekeeping), pinned metrics port
- [x] Slice 6: Updater/sync timeouts, task time limits, Mac stale lock; README
- [x] Slice 7: Release 0.4.26 and live verification on UNDIE + Mac

## 4. Verification
- Final: tsc --noEmit pass; npm run build pass; vitest 121/121 (27 files) on UNDIE/Windows.
- Mac native (temp checkout over SSH, npm ci): tsc pass; 117 passed, 1 skipped (Windows-only PS test), 3 failed in tests/desktop.test.ts = pre-existing Accessibility/keystroke permission exclusions also disclosed in TASK-20261023 release; not touched by this task.
- Regression proofs: distribution stall test times out on HEAD~ code and passes with the fix; guardian-fallback-probe would hang without the primary-ready timer fix (observed before fix).
- Live smoke (built dist, isolated temp root): occupied peer port -> supervisor stays up, public /health peer.state=retrying EADDRINUSE; freed port -> listening within ~1 s; peer /health returns hubId + deviceIds.
- Windows watchdog script exercised under powershell.exe 5.1 dry-run against fake /health and /ready: none, none, restart, ready, drain, drained, resume, start, ready.
- Review: self-review only (request mode 1); no subagent review of the implementation.
- Slices 1-2: tsc --noEmit pass; vitest 93/93 (24 files), new: peer-listener (8), agent-hub (3), guardian-fallback-probe (real Guardian over ws + wss), routing/recovery cases.

- Release: main fast-forwarded to branch, checks re-run on merged result (121/121), v0.4.26 commit 564b61e pushed. publish.ps1 passed typecheck/tests/build; Windows zip SHA-256 cbce939dfad0b667cad282c5df0cdacc97c896d935ef0a06e55dafbef912cf0e, macOS tar.gz SHA-256 86f3b61e5cc3caa91e53f9de6a751133cb79363d25fbe9cebecee7f111d99475; NAS KKSM2/KKS bootstrap updated to 0.4.26.
- Live (2026-11-03 ~15:10Z): updaters installed 0.4.26 on Mac (pid 78406) and UNDIE (pid 33436) within ~2 min. 8 public /health samples alternate both nodes; all report 2 devices, identical deviceSetHash 3e3a7476df121a53, peer=listening, tunnelReady=true, cluster consistent, drainRecommended=false.
- Both cloudflared connectors run with --metrics 127.0.0.1:20241, /ready readyConnections=4. Task limits: Updater PT30M, Cloudflared-Watchdog PT5M. New Windows watchdog first run wrote state reason=ready, no restart.
- Both agents: peer routes connected; public probe lands on both hubs, recognises them as covered, closes without hello and backs off 5 s -> 11 s -> 22 s (no supersede).
- Open finding outside scope: npm audit now reports zod (high, oversized constrained collections) and @hono/node-server (moderate, transitive serveStatic) advisories published after 0.4.25.

## 5. Completion
- Released as 0.4.26 and verified live on UNDIE and Mac. Remaining residual risk: an abruptly dead node can still receive its share of tunnel requests until Cloudflare drops its connector.
- Rollout notes: both nodes must run 0.4.26 for the hub announce; old hubs fall back to legacy parking. Installer re-registers the cloudflared task with --metrics, so the tunnel restarts once per node during update. Mac housekeeping takes over tunnel checks after update.

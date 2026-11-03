# TASK-20261103-cluster-connectivity: Stop intermittent MCP disconnects across active-active nodes

- Status: In Progress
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
- Slice 2: hub sends {type:"hub"} before auth; agent public route waits up to 3 s (NOMSOD_FALLBACK_PROBE_WAIT_MS) and closes 4007 without hello when hub is covered; covered probes re-sample 5 s doubling to 3 min; reset on primary close, peer prune, wake. Found second cause: primary ready cancelled the fallback timer, so the public route was never sampled while a primary was up.

## 3. Slices
- [x] Slice 1: Self-healing peer listener (supervisor) + server error handlers + /health peer state
- [x] Slice 2: Hub announce before hello + agent probe-based fallback routing + sampling backoff
- [ ] Slice 3: Async Tailscale discovery (supervisor + agent), Windows path fix, proxyPeerFile stall fix <- Current Focus 🎯
- [ ] Slice 4: Cluster consistency (hubId/deviceSetHash on /health, peer deviceIds, checker)
- [ ] Slice 5: Tunnel watchdog on local signals (Windows script + Mac housekeeping), pinned metrics port
- [ ] Slice 6: Updater/sync timeouts, task time limits, Mac stale lock; README

## 4. Verification
- Slices 1-2: tsc --noEmit pass; vitest 93/93 (24 files), new: peer-listener (8), agent-hub (3), guardian-fallback-probe (real Guardian over ws + wss), routing/recovery cases.

## 5. Completion

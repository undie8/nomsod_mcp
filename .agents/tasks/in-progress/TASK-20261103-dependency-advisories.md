# TASK-20261103-dependency-advisories: Clear zod and @hono/node-server advisories

- Status: In Progress
- Area: release
- Tags: dependencies, security, audit
- Summary: Upgrade zod (GHSA-mrhx-c7xc-m3w5) and MCP SDK so @hono/node-server reaches >=2.1.3 (GHSA-rmxm-3fg6-px4f); release 0.4.27.
- Owner: Claude Code desktop session (D:\Projects), single agent; user approved "ต่อ" after offer to update deps and release 0.4.27
- Branch: fix/dependency-advisories (base main)
- Scope: package.json, package-lock.json, VERSION, compatibility fixes if the SDK minor bump requires them
- Excluded: unrelated refactors, desktop permission behaviour

## 1. Goal and acceptance
- npm audit total=0; typecheck/build/tests pass on Windows and Mac; 0.4.27 deployed and both nodes healthy with 2 devices.

## 2. Findings & Context Discoveries
- 2026-11-03 audit: zod 4.6.5 (<4.6.6 high); @hono/node-server 1.19.17 via @modelcontextprotocol/node@2.1.1 (range >=1.19.10 <2.1.3 moderate).
- @modelcontextprotocol/node@2.1.2 allows @hono/node-server ^1.19.9 || ^2.1.3 and peers @modelcontextprotocol/server ^2.4.0.
- src uses only getRequestListener path via the SDK; serveStatic not used (inferred non-exploitable).

## 3. Slices
- [ ] Slice 1: Upgrade deps, verify locally and on Mac <- Current Focus 🎯
- [ ] Slice 2: Release 0.4.27 and live verification

## 4. Verification

## 5. Completion

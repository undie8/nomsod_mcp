# TASK-20261103-dependency-advisories: Clear zod, @hono/node-server, ws, and hono advisories

- Status: Completed
- Area: release
- Tags: dependencies, security, audit
- Summary: Upgraded zod (GHSA-mrhx-c7xc-m3w5) and @hono/node-server (GHSA-rmxm-3fg6-px4f) in 0.4.27 (shipped across 0.4.28–0.4.42), and cleared follow-up advisories in ws (GHSA-37g9-w4hg-h9qr -> 8.23.1) and hono (<=4.13.15 -> 4.13.23) on 2026-12-06.
- Owner: Nomsod MCP session (D:\Projects)
- Branch: main
- Scope: package.json, package-lock.json, VERSION, compatibility fixes if required
- Excluded: unrelated refactors, desktop permission behaviour

## 1. Goal and acceptance
- npm audit total=0; typecheck/build/tests pass; releases deployed across Windows and Mac.

## 2. Findings & Context Discoveries
- 2026-11-03 audit: zod 4.6.5 (<4.6.6 high); @hono/node-server 1.19.17 via @modelcontextprotocol/node@2.1.1 (range >=1.19.10 <2.1.3 moderate).
- 2026-11-03 fix landed on main (9fd9767) and shipped into production in subsequent releases through 0.4.42 (live on Undie and mac).
- 2026-12-06 audit: `ws` 8.0.0–8.22.2 (high, GHSA-37g9-w4hg-h9qr) and `hono` <=4.13.15 (moderate, GHSA-4m76-xfj5-7975 / GHSA-h7mg-cq63-vhpq / GHSA-46wx-v44x-9hh2 / GHSA-4h7h-rv7c-7m2v / GHSA-3gg2-335m-rxc6).

## 3. Slices
- [x] Slice 1: Upgrade zod & MCP SDK (`@hono/node-server` >=2.1.3), verify locally and on Mac
- [x] Slice 2: Deployed via subsequent releases (both nodes running 0.4.42 as of 2026-12-06)
- [x] Slice 3: Run `npm audit fix` on 2026-12-06 (`ws` -> 8.23.1, `hono` -> 4.13.23), verify `npm audit` = 0 and full tests pass

## 4. Verification
- 2026-11-03: zod 4.6.7, @modelcontextprotocol/server 2.4.0, @modelcontextprotocol/node 2.1.2, @hono/node-server 2.1.6.
- 2026-12-06: `npm audit fix` updated `ws` to `8.23.1` and `hono` to `4.13.23`; `npm audit` reported `0 vulnerabilities`. Full `typecheck`, `build`, and `vitest run` verified on Windows (`main`).

## 5. Completion
- Completed on 2026-12-06. Moved from `in-progress/` to `completed/` and recorded in `.agents/tasks/index.md`.
- Note: Lockfile update (`ws` 8.23.1, `hono` 4.13.23) is committed on `main`; deploy to live nodes whenever the next release (`0.4.43`) is published.

# Nomsod Mini & Progressive Device Disclosure Specification (v2.1)

- **Status:** v2.1 Approved — Incorporates all three v2.1 design-review audits (Invariant & Data-Model, Contract & UI Parity, Adversarial Security) and locked user decisions (**1a**, **2a**, **3a**). Part 1 (**Slice S1**) completed & verified.
- **Supersedes:** v2.0 (flat single-cluster-per-email registry, same-origin `/admin` + `/portal`, Main-origin 7-tab proxy, bidirectional `accessMode` RPC, inline JSON export).
- **Date:** 2026-12-13
- **Baseline Repo Version:** `v0.4.147` (`main` @ `eaedebf`, Main cluster `nomsod-main-v1`)
- **S1 Verification:** `npm run typecheck` (0 errors), `npm test` (116/116 files, 755 passed, 2 skipped), `npm run build` (0 errors), `node scripts/doctor.mjs --offline` (OK, 0 failures).

## 1. Locked Product Decisions

1. **Progressive Disclosure on Main MCP (Part 1 — S1 Complete):** Default `list_computers` returns full descriptors for `core` cluster agents and virtual `ssh` targets, collapsing `support` guests and federated `mini` nodes into compact counts with a passive hint (expanded only on explicit request). Blanket `ping_device` and `GET /jobs` default to online `core` devices only (`cap = 50`, `concurrency = 8`).
2. **Dedicated Multi-Tenant Mini Gateway on `KKSM2` (Part 2):** Mini Gateway, OAuth/OIDC, tenant registry, admin/portal UIs, and tenant data stores run inside **1 multi-tenant Node.js Docker container** paired with **1 dedicated `cloudflared` tunnel sidecar** (`+2` containers total) on standby Synology NAS **`KKSM2`**. Main cluster (`nomsod-main-v1`) stays on its existing architecture; Mini continues operating normally while Main PCs are offline.
3. **Two-Origin Split on One `cloudflared` Tunnel (`Decision 1a`):** No wildcard TLS, no paid Cloudflare Advanced Certificate Manager (ACM), no Public Suffix List (PSL) wait, and zero extra containers:
   - **`https://mini.nomsod.net`** — Mini user portal (`/portal*`), MCP endpoints (`/c/mini_<12hex>/mcp`, `/mcp`), OAuth/OIDC & RFC 9728/8414 discovery, Agent WebSocket (`WS /agent`), `/enroll/bootstrap`, `/install/*`, and Ed25519 `POST /admin-rpc` + streaming `GET /admin-rpc/exports/<ticketId>`.
   - **`https://admin-mini.nomsod.net`** — Standalone `mini-admin` Launcher and 7-tab tenant console (routed via a second ingress rule inside the same `cloudflared` tunnel sidecar). Completely isolates Admin cookies, storage, and Cloudflare Access sessions from user-facing `/portal`.
   - **Main Origin Protection:** Main's `/mini` and `/mini/<userId>` UI renders **strictly plain-text (`textContent`)** user cards and lifecycle controls (Invite, Suspend, Resume, Revoke, Create Cluster, Reset `google_sub`) proxied via Ed25519 `/admin-rpc`, with a deep link to `https://admin-mini.nomsod.net/u/<userId>/c/<clusterId>` to open the full 7-tab console. Untrusted tenant data-plane content (sessions, memories, skills, policies, relay responses, device logs) is **never** rendered inside Main's origin.
4. **3-Level Hierarchy, Single-Owner in v2.1 (`Decision 2a`):** `User (usr_<12hex>)` -> `Cluster (mini_<12hex>, 1..N)` -> `Device (innerDeviceId, 1..N)`. Wait-free forward compatibility: the registry carries `schemaVersion`, `Cluster.ownerUserId` as the sole ownership source of truth, owner-only `memberships[]` entries (non-owner `role: "member"` mutations rejected by policy in v2.1), and a single `authorizeClusterAccess(actor, clusterId, action)` boundary so optional multi-user cluster sharing can ship cleanly in a post-S5 slice (`S6`).
5. **Strict Invite-Only Google OAuth Allowlist (Zero Public Signup):** No open registration and no anonymous invite redemption. `ownerCanInviteMembers` is hard-locked to `false` in v2.1. An Admin pre-adds the user's Google email before first sign-in (auto-provisioning 1 default cluster in `"pending_activation"` status):
   - Unlisted Google emails are rejected immediately (`403 access_denied`) without creating any record or revealing allowlist membership.
   - `email_verified === true` is mandatory on every sign-in.
   - First verified sign-in transitions `User.status` `invited -> active`, flips the user's default cluster `pending_activation -> active`, and pins the immutable `google_sub`.
   - Every subsequent sign-in requires a constant-time exact `google_sub` match (`403 identity_mismatch` on drift until an Admin explicitly triggers `reset_user_sub`).
6. **Instant Authoritative Kill-Switch (Millisecond Enforcement):** Control-plane mutations (`suspend`, `revoke`, `reset_user_sub`, `remove_membership`, `revoke_device`) increment a single persisted strictly monotonic `revocationSeq`, bump entity `minTokenSeq` and `*TokenVersion`, synchronously abort open MCP SSE streams and pending RPC `AbortController`s, purge refresh tokens / sessions, and terminate matching device WebSockets (`4003` / `4004` / `4005` / `4008`).
7. **One-Way Ed25519 Admin Bridge with Downgrade-Only `accessMode` (`Decision 3a`):** Main invokes `POST https://mini.nomsod.net/admin-rpc` (also gated by a Cloudflare Access Service Token). `KKSM2` holds **only Main's Ed25519 public key**.
   - Default cluster `accessMode` is `"managed"` (explicitly disclosed and accepted at install; enum `"managed" | "on-demand" | "disabled"`).
   - Account and abuse-containment RPCs remain permitted even when `accessMode === "disabled"`.
   - Data-plane, export, membership-add, and enroll-token RPCs require `accessMode === "managed"` or an active unexpired `on-demand` grant (`onDemandGrantExpiresAtMs > Date.now()`).
   - `set_cluster_access_mode` over `/admin-rpc` permits **privilege downgrades only** (`managed -> on-demand/disabled`, or revoking an active `on-demand` grant early). Granting/upgrading back to `on-demand` (bounded TTL, `<= 24h`) or `managed` requires the cluster owner authenticating on `mini-portal` — or an emergency local host CLI override executed directly on `KKSM2` that appends an owner-visible audit log entry.
8. **Main-Only `Workers`:** The `Workers` Launcher card, header link, and `/workers*` reverse proxy exist exclusively on Main. `/workers` is never registered on `nomsod-mini` (`404` on both Mini origins), and `nomsod-mini` aborts at startup (fail-closed) if any Workers token or Workers proxy env var is present.
9. **Bundled Agent-Only Client & Handshake Versioning:** Gateway, Supervisor, OAuth, Admin UI, Portal UI, and `src/mini/` code stay exclusively inside `KKSM2`. End-user machines receive a minified `esbuild` Agent-only bundle (zero `.ts`/`.map`, zero server modules, zero embedded secrets or internal hostnames). Routine UI, auth, kill-switch, MCP-layer, and policy updates deploy only to **Main** and **`KKSM2`**. During WS handshake, Agents report `agentVersion` and `protocolVersion`, compared against server `minAgentVersion` so backward-compatible older Agents stay connected with an update notice in the Install tab.

## 2. Target Host & Repository Baseline

### 2.1 `KKSM2` Verified Host Baseline (2026-12-13)

| Attribute | Verified Value | Design Implication |
| :--- | :--- | :--- |
| Hardware / OS | Synology **DS920+**, DSM `7.2.1-69057` Update 6 | Standby NAS; keeps primary NAS (`KKSM1`) untouched. |
| Kernel / Arch | `Linux 4.4.302+ x86_64` (cgroups v1 `cgroupfs`, upstream EOL; `MemoryLimit=true`, `SwapLimit=true`, `CpuCfsQuota=false`, `PidsLimit=false`, `SecurityOptions=[name=apparmor]`) | Zero native C++ addons; keep `UV_USE_IO_URING=0` (portable fallback); verified **`node:22-bookworm-slim`** (`node v22.24.0`, `libuv 1.51.0`, `OpenSSL 3.5.10`, `glibc 2.36`, digest `sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070`, `~216.3 MiB`) passes 8/8 runtime checks on `KKSM2` (post-test RSS `60.3 MiB`, `11` threads). No kernel `seccomp` reported by Docker (`apparmor` only). |
| CPU | Intel Celeron J4125 (4 cores @ 2.00 GHz); observed load `2.47 / 2.10 / 2.32` | **`cpus:` (CFS quota) is unsupported** on kernel `4.4.302+` (Docker exits `125`, `NanoCPUs can not be set`). Use verified `cpuset` + `cpu_shares` instead (e.g. `cpuset: "3"`, `cpu_shares: 256` for `nomsod-mini`; `cpu_shares: 128` for `cloudflared`). |
| PIDs / File Limits | `pids` cgroup controller disabled (`PidsLimit=false`; `--pids-limit` discarded with warning) | Use verified `ulimits.nproc: { soft: 64, hard: 64 }` and `ulimits.nofile: { soft: 1024, hard: 2048 }`. UID `10001` is unused on `KKSM2` (`0` procs, `0` passwd entries); assign a **distinct** non-root UID to `cloudflared` so `RLIMIT_NPROC` is not shared across containers. |
| Memory | `11 GiB` total (`6.8 GiB` used, **`4.2 GiB` available**, **`4.3 GiB / 8.9 GiB` swap used**) | Set `mem_limit: 512m`, **`memswap_limit: 512m`** (verified `536870912` bytes each; no swap-thrash GC stalls), `NODE_OPTIONS=--max-old-space-size=256`, `MALLOC_ARENA_MAX=2`. |
| Storage | `/volume1` (`btrfs`): **`7.4 TB` available** of `14 TB` (48% used) | Deploy root `/volume1/docker/nomsod-mini`; enforce per-cluster byte (`500 MiB`, 4 KiB block rounding) and file-count (`10,000`) quotas. |
| Container Runtime | Docker `24.0.2` (`/usr/local/bin/docker`), Compose `v2.20.1`, **47 active containers** | Dedicated isolated bridge `nomsod_mini_net`; zero shared app networks or unrelated host bind mounts; hardened non-root containers. |

### 2.2 Repository Guardrails (`package.json` & `tests/architecture-guard.test.ts`)

- **Runtime Dependencies (4 total, zero native addons):** `@modelcontextprotocol/node`, `@modelcontextprotocol/server`, `ws`, `zod` (Node `>=22`).
- **Hard Guardrails (must remain green on every slice):**
  - Every `.ts` file under `src/` is `<= 1,000` lines.
  - Zero circular imports across `src/`.
  - Zero `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`; zero explicit `any` (`unknown` + Zod `.safeParse()`); zero mid-file static imports.
  - Version parity across `VERSION`, `package.json`, `package-lock.json`, `native/nomsod-native/Cargo.toml`, and `Cargo.lock`.
- **Extended Layer Boundaries (enforced in `tests/architecture-guard.test.ts`):**
  - `src/shared/` — pure leaf (holds `device-visibility.ts`, `ssrf-ip.ts`, `mini-types.ts`, `mini-contracts.ts`).
  - `src/dashboard-ui/` *(extracted in S3b)* — stateless HTML/CSS/client-script presentation + `buildDashboardCsp`, `isSameOriginAction`, `readJsonBody`; imports only `src/shared/` (never `supervisor/`, `mini/`, `gateway/`, `bootstrap/`, or `agent/`). Re-exported from `src/supervisor/dashboard-html.ts` for backwards-compatible imports.
  - `src/agent/` — cannot import `mini/`, `dashboard-ui/`, `supervisor/`, `gateway/`, or `bootstrap/`.
  - `src/mini/` — cannot import `bootstrap/`; never imports Main dashboard, Workers proxy, or Main control/public HTTP server modules from `supervisor/` (only explicitly allowlisted peer-sync-disabled store/SSRF helpers until extracted to a pure layer).
  - `src/supervisor/` — cannot import `bootstrap/` or `src/mini/` runtime internals (communicates with Mini exclusively via typed contracts in `src/shared/mini-contracts.ts` over HTTPS Ed25519).

## 3. Architecture, Origins & Storage Layout

```text
  [Gemini / MCP Client]  ──HTTPS──┐
  [Tenant Owner Browser] ──HTTPS──┼──> Cloudflare Edge
  [Mini User PC (Agent)] ──WSS────┤      ├── https://mini.nomsod.net
  [Main Hub (1-way RPC)] ──HTTPS──┤      │     (CF Access bypass: /.well-known/*, /oauth/*, /mcp*, /agent)
                                  │      │     (CF Access Service Token: /admin-rpc*)
  [Admin Browser]        ──HTTPS──┘      └── https://admin-mini.nomsod.net
                                               (CF Access App + Google OAuth allowlist)
                                                   │  single tunnel (2 ingress rules, metrics disabled)
                                                   ▼
                                             [cloudflared sidecar]  (128m RAM, non-root, read-only)
                                                   │  isolated docker bridge (nomsod_mini_net, no host ports)
                                                   ▼
                                             [nomsod-mini server]   (512m RAM / 512m memswap, max-old-space=256)
                                               ├── Host dispatcher (strict mini vs. admin-mini surface bind)
                                               ├── Runtime Guard (blocks child_process / worker_threads / Workers env)
                                               ├── Invite-only Google OAuth 2.0 + OIDC (RFC 9728 / 8414 / 8707)
                                               ├── TenantRegistry (FIFO mutex + atomic fsync registry.json)
                                               ├── TenantHub (always-resident WS + SSE + pending RPC abort index)
                                               ├── TenantManager (pinned LRU store cache, pinCount === 0 eviction)
                                               ├── StorageQuotaLedger (4 KiB rounding + maxFiles + O_NOFOLLOW)
                                               ├── Portal UI (/portal* on mini.nomsod.net only)
                                               ├── Admin UI (/* on admin-mini.nomsod.net only)
                                               └── Ed25519 Bridge (/admin-rpc + streaming /admin-rpc/exports/:ticket)
                                                   │  single rw mount (nosuid,nodev)
                                                   ▼
                                             /volume1/docker/nomsod-mini/data
                                               ├── registry.lock          (exclusive boot lockfile)
                                               ├── registry.json          (+ .prev backup, atomic tmp rename)
                                               ├── presence.json          (debounced volatile lastSeen/lastLogin)
                                               ├── oauth-state.json       (hashed auth codes, refresh tokens, DCR)
                                               ├── admin-rpc-nonces.json  (persistent (kid, nonce) replay cache)
                                               ├── audit/
                                               │   ├── admin-actions.jsonl  (hash-chained)
                                               │   ├── admin-rpc.jsonl      (hash-chained)
                                               │   └── auth-events.jsonl
                                               └── tenants/
                                                   └── mini_<12hex>/
                                                       ├── profile/         (AGENTS.md, skills/)
                                                       ├── memory/
                                                       ├── sessions/
                                                       ├── coordination/
                                                       ├── relays/
                                                       └── audit/           (includes owner-visible admin events)
```

## 4. 3-Level Data Model, State DAGs & Credential Lifecycles

### 4.1 Registry Snapshot (`src/shared/mini-types.ts`)

Top-level JSON stored in `/data/registry.json`:
- `schemaVersion: 1`
- `revision: number` (incremented on every committed write)
- `revocationSeq: number` (strictly monotonic global revocation counter; immune to NTP clock steps on `DS920+`)
- `users: MiniUserRecord[]`
- `clusters: MiniClusterRecord[]`
- `memberships: MiniMembershipRecord[]`
- `devices: MiniDeviceRecord[]`
- `enrollTokens: MiniEnrollTokenRecord[]`

Identifier & actor formats (generated with collision retry inside the write mutex):
- `userId`: `^usr_[a-f0-9]{12}$` (6 cryptographically random bytes, lowercase hex).
- `clusterId`: `^mini_[a-f0-9]{12}$` (matches `MINI_CLUSTER_ID_RE` and `parseMiniDeviceId` from S1).
- `slug`: `^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$` (partial uniqueness per `ownerUserId` across `status !== "revoked"`; display-only, never used as filesystem key).
- `innerDeviceId`: `^[a-zA-Z0-9._-]{1,64}$`, explicitly rejecting `"."`, `".."`, leading/trailing spaces, `:`, `/`, `\`, and nested external prefixes (`ssh_`, `support_`, `mini_`). Wire ID is `${clusterId}:${innerDeviceId}` via `formatMiniDeviceId`.
- `actorId`: discriminated union string `` `usr_${string}` | `admin:${string}` | "system" ``. Admin principals live in env config (`NOMSOD_MINI_ADMIN_EMAILS`, pinned `google_sub`, and Ed25519 `keyId`s), completely separate from regular `User` rows.

Entity fields:
- **`MiniUserRecord`:**
  - `userId`, `displayName` (plain text, `1..80` chars, control chars stripped), `email` (trimmed, ASCII-lowercased; partial unique across `status !== "revoked"`), `googleSub: string | null` (partial unique when non-null across `status !== "revoked"`).
  - `status`: `"invited" | "active" | "suspended" | "revoked"`.
  - `userTokenVersion: number`, `minTokenSeq: number`.
  - `defaultClusterId: string | null`.
  - `canCreateClusters: boolean` (default `false`).
  - `quotas`: `{ maxClusters: number; maxDevicesPerCluster: number; maxStorageBytesPerCluster: number; maxFilesPerCluster: number }` (defaults: `3`, `5`, `524_288_000`, `10_000`). **Creation-time defaults only** for newly provisioned clusters (`maxClusters` is live-enforced across `ownerUserId === userId && status !== "revoked"`).
  - `rebindExpiresAtMs?: number` (set during `reset_user_sub`; default `15–30 min`, max `30 min`).
  - `createdAtMs`, `updatedAtMs`, `createdBy: MiniActorId`, `verifiedAtMs?`, `suspendedAtMs?`, `revokedAtMs?`, `revokedBy?: MiniActorId`, `statusReason?`.
- **`MiniClusterRecord`:**
  - `clusterId`, `ownerUserId`, `slug`, `displayName`.
  - `status`: `"pending_activation" | "active" | "suspended" | "revoked"`.
  - `clusterTokenVersion: number`, `minTokenSeq: number`.
  - `accessMode`: `"managed" | "on-demand" | "disabled"` (default `"managed"`).
  - `onDemandGrantExpiresAtMs?: number` (required and `> now` when `accessMode === "on-demand"`, capped at `<= 24h` when granted from `/portal`).
  - `quotas`: `{ maxDevices: number; maxStorageBytes: number; maxFiles: number }` (**sole runtime ceiling**, copied from `user.quotas` at creation and individually overridable by Admin).
  - `allowSupportGuests: false` (locked `false` in v2.1; rejected if set `true` until a dedicated guest auth model is specified).
  - `ownerCanInviteMembers: false` (locked `false` in v2.1).
  - `createdAtMs`, `updatedAtMs`, `createdBy: MiniActorId`, `activatedAtMs?`, `suspendedAtMs?`, `revokedAtMs?`, `revokedBy?: MiniActorId`, `statusReason?`.
- **`MiniMembershipRecord`** (unique composite key `(userId, clusterId)`):
  - `userId`, `clusterId`, `role`: `"owner" | "member"` (**v2.1 rejects `"member"` mutations in policy**), `status`: `"active" | "removed"`.
  - `membershipTokenVersion: number`, `minTokenSeq: number`.
  - `createdAtMs`, `updatedAtMs`, `invitedBy: MiniActorId`, `removedAtMs?`, `removedBy?: MiniActorId`.
  - Invariant verified on every write and boot load: every non-revoked cluster has exact cardinality `1` for `(ownerUserId, clusterId)` with `role === "owner"` and `status === "active"`. Re-adding a removed row (in future `S6`) mutates in place while preserving its bumped `membershipTokenVersion` and `minTokenSeq`.
- **`MiniDeviceRecord`** (unique composite key `(clusterId, innerDeviceId)`):
  - `clusterId`, `innerDeviceId`, `displayName`, `platform`, `tokenHash` (globally unique SHA-256 hex digest of `nmd_<>=43-char-base64url>`, `>= 32` random bytes).
  - `status`: `"active" | "revoked"`. Active devices count toward `cluster.quotas.maxDevices`; revoked tombstones are pruned beyond `50` oldest per cluster to bound `registry.json`.
  - `enrolledAtMs`, `enrolledBy: MiniActorId`, `revokedAtMs?`, `revokedBy?: MiniActorId`, `lastAgentVersion?`.
  - Volatile `lastSeenAtMs` and user `lastLoginAtMs` are kept **in memory** and debounced to `presence.json` (every `60–300s`, non-blocking, no `fsync`).
- **`MiniEnrollTokenRecord`:**
  - `tokenHash` (globally unique SHA-256 hex digest of `nme_<>=43-char-base64url>`, `>= 32` random bytes).
  - `clusterId`, `createdBy: MiniActorId`, `issuedAtSeq: number`, `label?`, `expiresAtMs` (`<= 15 min`, default `10 min`), `usedAtMs?`, `usedByDeviceId?`.
  - Consumed atomically alongside `effectiveClusterStatus === "active"` and the `cluster.quotas.maxDevices` check inside the write mutex. Invalidated automatically if `cluster`, `owner`, or `createdBy` (when a `usr_*`) bumps `minTokenSeq` above `issuedAtSeq`.

### 4.2 Entity State DAGs & `defaultClusterId` Invariants

- **`User.status` transitions:**
  - `invited -> active` (only upon first verified Google OIDC sign-in; sets `googleSub` and `verifiedAtMs`, clears `rebindExpiresAtMs`, and atomically promotes any owned `"pending_activation"` cluster with `status === "pending_activation"` to `"active"`).
  - `invited -> suspended`, `active -> suspended` (bumps `revocationSeq`, assigns `user.minTokenSeq = revocationSeq`, increments `userTokenVersion`, leaves stored `Cluster.status` untouched so independent cluster suspensions are preserved).
  - `suspended -> active` (only if `googleSub !== null && verifiedAtMs !== undefined`); `suspended -> invited` (if `googleSub === null`).
  - `active -> invited` (only via Admin `reset_user_sub`: bumps `revocationSeq`/`minTokenSeq`/`userTokenVersion`, sets `googleSub = null`, clears `verifiedAtMs`, sets `rebindExpiresAtMs = now + ttlMs` (`15–30 min`), revokes all sessions/refresh tokens, disconnects active WS streams/agents if requested; if `now > rebindExpiresAtMs` before sign-in, lazily/periodically transitions to `suspended`).
  - `invited | active | suspended -> revoked` (**terminal**; atomic transaction bumps `revocationSeq`, cascade-revokes all owned clusters and active devices, sets all memberships to `"removed"`, clears `defaultClusterId = null`, retains row for referential/audit integrity; optional hard-delete allowed only for never-verified `invited` users with zero devices and zero cluster data). Re-inviting a revoked email always allocates a **new** `userId`.
  - Invariant: `User.status === "active"` **always implies** `googleSub !== null && verifiedAtMs !== undefined`.
- **`Cluster.status` transitions:** `pending_activation -> active` (owner first verified login), `pending_activation | active -> suspended`, `suspended -> active` (or `pending_activation` if owner `googleSub === null`), `pending_activation | active | suspended -> revoked` (**terminal**, revokes devices and pending `nme_*` tokens, clears owner's `defaultClusterId` if it matched).
- **Dynamic effective cluster status:**
  - `effectiveClusterStatus(cluster, owner)` evaluates in precedence order: `revoked` (either `revoked`) > `suspended` (either `suspended`, or owner `rebindExpiresAtMs` expired) > `pending_activation` (either `pending_activation` / `invited`) > `active`.
- **`User.defaultClusterId: string | null`:**
  - When non-null, MUST reference an existing cluster with `status !== "revoked"` and an active membership for that user.
  - Remains set when that cluster is `suspended` so `/mcp` fails closed (`403 cluster_suspended`) and recovers automatically upon resume.
  - Cleared atomically to `null` only when that cluster becomes `revoked` or its membership becomes `removed`. **Never** auto-reassigned to another cluster.

### 4.3 Credential Table & Shared Live Verifier

All opaque secrets are `>= 256`-bit CSPRNG values stored exclusively as SHA-256 hex digests, compared in constant time, and stamped with `issuedAtSeq = registry.revocationSeq` inside the same synchronous tick that verifies `status === "active"`.

| Credential | TTL | Rotation / Single-Use | Binding & Scope |
| :--- | :--- | :--- | :--- |
| OAuth Authorization Code | `<= 60s` | Single-use | PKCE `S256`, `userId`, `googleSub`, `boundClusterId`, `resource` (`aud`), `issuedAtSeq`. |
| OAuth Access Token | `1h` | Short-lived bearer | Mandatory `boundClusterId`, canonical `aud` URI, `userId`, `googleSub`, `userTokenVersion`, `clusterTokenVersion`, `membershipTokenVersion`, `issuedAtSeq`. |
| OAuth Refresh Token | `30d` | Single-use rotation (replay revokes entire token family) | Mandatory immutable `boundClusterId` (cannot swap/clear on refresh), `issuedAtSeq`. |
| Portal Session Cookie | Idle `24h` / Abs `7d` | Rotated on login; hashed server-side | `__Host-nomsod_mini_portal` (`HttpOnly; Secure; SameSite=Lax; Path=/`) on `mini.nomsod.net`, `surface: "mini-portal"`, `issuedAtSeq`. |
| Admin Session Cookie | Idle `8h` / Abs `24h` | Rotated on login; hashed server-side; separate signing key | `__Host-nomsod_mini_admin` (`HttpOnly; Secure; SameSite=Lax; Path=/`) on `admin-mini.nomsod.net`, `surface: "mini-admin"`, verified alongside CF Access JWT. |
| Enrollment Token (`nme_*`) | `10m` (max `15m`) | Single-use atomic redeem | `clusterId`, `createdBy`, `issuedAtSeq`. |
| Device Token (`nmd_*`) | Until revoked | Per-device secret returned once at bootstrap | `(clusterId, innerDeviceId)`, unique `tokenHash`. |

Single shared verifier used across `/oauth/authorize`, `/oauth/token`, `/enroll/bootstrap`, `/mcp`, `/c/:clusterId/mcp`, `/portal/api/*`, and `WS /agent`:
1. `effectiveClusterStatus(cluster, owner) === "active"`.
2. `user.status === "active"` and `user.googleSub !== null` and constant-time `token.googleSub === user.googleSub`.
3. `membership.status === "active"`.
4. `token.issuedAtSeq >= max(user.minTokenSeq, owner.minTokenSeq, cluster.minTokenSeq, membership.minTokenSeq)`.
5. Exact version matches on bound tokens (`userTokenVersion`, `clusterTokenVersion`, `membershipTokenVersion`).
6. Duplicate HTTP `Cookie` headers bearing the same `__Host-*` name are rejected fail-closed.

### 4.4 Crash-Safe Persistence (`src/mini/tenant-registry.ts`)

- All mutations execute serially inside an async **FIFO mutex**: validate against current snapshot -> build immutable next snapshot (`revision + 1`) -> run full cross-entity invariant validator + `zod` schema -> write `registry.json.tmp.<pid>.<rev>` (`mode 0o600`) in the **same directory** -> `fsync(tmpFd)` -> `close(tmpFd)` -> update `registry.json.prev` -> atomic `rename(tmp, registry.json)` -> `fsync(dirFd)` -> swap in-memory snapshot only after rename succeeds.
- On boot, acquire exclusive `/data/registry.lock` (fail startup if already locked by a live PID), clean orphaned `registry.json.tmp.*`, parse `registry.json` with `zod`, verify all invariants, and **fail closed** on corruption (never auto-initialize an empty registry over a corrupt/unreadable file).

## 5. Google OIDC, RFC 9728 / 8414 / 8707 & MCP Routing

### 5.1 Google OIDC & Email Canonicalization

- Mini uses a **dedicated Google OAuth Client ID and secret**, completely disjoint from Main.
- Normalization: `trim()`, reject ASCII control chars, internal whitespace, non-ASCII confusables, and multiple `@`, then ASCII-lowercase. Do **not** blindly strip `.` or `+tag` across arbitrary Google Workspace domains (show a non-blocking Admin warning at invite time when a new `@gmail.com` / `@googlemail.com` address matches an existing dot/plus-canonicalized invite).
- Authorization Code Flow requires PKCE (`S256`), single-use `state`, OIDC `nonce`, and a random browser-binding cookie (`__Host-nomsod_mini_bind` on `mini.nomsod.net`, `__Host-nomsod_admin_bind` on `admin-mini.nomsod.net`).
- Cryptographically validate Google's `id_token` signature (cached JWKS, asymmetric `alg` allowlist), `iss` (`https://accounts.google.com` or `accounts.google.com`), `aud` (exact Mini Client ID), `exp`, `nbf`, `nonce`, and `email_verified === true`. Reject emails listed in `NOMSOD_MINI_BLOCKED_EMAILS`.
- On `https://admin-mini.nomsod.net`, every request independently verifies `Cf-Access-Jwt-Assertion` via Cloudflare's cached team JWKS (asymmetric `alg` allowlist, `iss`, exact app `aud`, `exp`/`nbf` — never trusting raw email headers alone), confirms its email matches the Google OIDC session email and `NOMSOD_MINI_ADMIN_EMAILS`, and pins admin `google_sub`.

### 5.2 MCP Endpoint Routing & OAuth Discovery (`https://mini.nomsod.net`)

Keep `/.well-known/*`, `/oauth/*`, `/mcp`, and `/c/*/mcp` **outside** Cloudflare Access gating so standard MCP clients complete discovery unimpeded.

- **Primary per-cluster endpoint:** `https://mini.nomsod.net/c/mini_<12hex>/mcp`
  - Discovery doc: `GET /.well-known/oauth-protected-resource/c/mini_<12hex>/mcp` (served deterministically for *any* syntactically valid `^mini_[a-f0-9]{12}$` to avoid an unauthenticated existence oracle; membership/existence checked only after auth).
- **Default shortcut endpoint:** `https://mini.nomsod.net/mcp`
  - Discovery doc: `GET /.well-known/oauth-protected-resource/mcp`.
  - Dispatches **internally** (never HTTP `302`/`307`, preserving `Authorization` headers and Streamable HTTP). Fails closed with `409 default_cluster_unset` if `defaultClusterId === null` or `403 cluster_suspended` if suspended.
  - At authorization/consent time, resolves and binds `boundClusterId` into the code, access token, and refresh token; active `Mcp-Session-Id` entries are pinned to `(googleSub, resolvedClusterId)` so changing `defaultClusterId` returns `404 Session not found` for clean re-initialization.
- **`?cluster=` dropped:** Any request supplying `?cluster=` on `/mcp` or `/c/<id>/mcp` is rejected with `400 invalid_cluster_selector` (eliminates RFC 8707 Section 2 conflicts, routing-precedence smuggling, and cluster-ID leakage in logs).
- **Authorization server metadata:** `GET /.well-known/oauth-authorization-server` anchored to exact root issuer `https://mini.nomsod.net` (no trailing-slash drift).
- **Challenge headers & audience binding:** Emit `WWW-Authenticate: Bearer resource_metadata="<metadataUrl>", scope="..."` on `401` and `WWW-Authenticate: Bearer error="insufficient_scope", resource_metadata="...", scope="..."` on `403`. Every access token's `aud` must equal the exact canonical requested resource URI (no cross-cluster replay).
- **Live stream teardown:** `TenantHub` tracks open MCP SSE streams and pending RPC `AbortController`s keyed by `(userId, clusterId, innerDeviceId?)` and aborts them synchronously whenever `revocationSeq` advances for a matching entity.

## 6. Multi-Tenant Isolation, `KKSM2` Security & Storage Quotas

### 6.1 Decoupled `TenantHub` & Pinned `TenantManager`

- **`TenantHub` (`src/mini/tenant-hub.ts`)** is always resident in memory (lightweight maps only — never evicted by LRU): tracks active Agent sockets keyed by `formatMiniDeviceId(clusterId, innerDeviceId)`, open MCP SSE stream controllers, and pending RPCs tagged with `{ clusterId, innerDeviceId, callerUserId, tokenId, controller }`.
- **`TenantManager` (`src/mini/tenant-manager.ts`)** lazily opens per-tenant store bundles (with peer sync disabled) in an LRU cache (`MAX_HOT_TENANTS = 16`, idle eviction `15 min`):
  - Every active Agent WS, SSE stream, in-flight RPC, streaming export, or active disk write holds a `pinCount` lease (released in `finally`/`close`). Eviction is permitted **strictly when `pinCount === 0`**.
  - Concurrent cold loads for the same `clusterId` coalesce via a **single-flight promise map**.
  - Enforce global admission caps (`maxSockets = 256`, `maxConcurrentExports = 2`, max `1` export per cluster), returning `429`/`503` when saturated.
- **WebSocket guardrails & close codes (`WS /agent`):**
  - `WebSocketServer` configured with `perMessageDeflate: false`, `maxPayload: 2 * 1024 * 1024` (`2 MiB`), pre-auth socket cap `64`, `64 KB` max hello, `10s` hello timeout, per-socket `bufferedAmount` disconnect cap (`8 MiB`), and ping/pong dead-peer reaping (`30s`).
  - Live disconnect close codes:
    - `4003` — `cluster_suspended` (cluster or owner suspended; agent uses slow jittered backoff `30s–300s`).
    - `4004` — `cluster_revoked` (cluster or owner revoked; agent halts reconnecting cleanly until re-enrolled).
    - `4005` — `device_revoked` (single device revoked; agent halts reconnecting cleanly until re-enrolled).
    - `4008` — `session_revoked` (portal/SSE stream only; does not drop cluster device sockets).
    - `4009` — `agent_version_unsupported` (optional fatal reject when below `minAgentVersion`).
  - Pre-upgrade / repeated reconnects from already-denied credentials return HTTP `401`/`403` with `X-Nomsod-Close-Code` and `Retry-After` before allocating `ws` state, behind per-IP and per-`tokenHash` rate limits.
  - In-band `hello` reports `agentVersion` and `protocolVersion`; server compares against `MIN_AGENT_VERSION` and flags outdated-but-compatible agents in overview metadata for the Install tab badge.

### 6.2 Mini Execution Guard, SSRF & Container Hardening

1. **Zero local/hub code execution (`stdio` banned):** Mini allows only remote `https:` `streamable-http` MCP servers (never `stdio`, `file://`, or shell hooks — rejected in API schemas and tenant loader). Startup installs a Mini-mode runtime guard disabling `child_process` and `worker_threads` spawning inside `nomsod-mini`, and strips interactive shells/network CLIs (`curl`, `ssh`) from the final Docker image stage where feasible.
2. **Zero hub-side SSH:** `nomsod-mini` never opens outbound SSH connections or stores SSH private keys/passphrases. `ssh-mesh*` and `ssh-targets*` routes return `404` across all three Mini surfaces in v2.1 (if metadata-only, agent-dialed SSH targets are added post-S5, every field must pass strict allowlists rejecting leading `-`, whitespace, control chars, shell metacharacters, and raw OpenSSH options).
3. **Comprehensive outbound HTTP SSRF defense:** Route *all* tenant-influenced outbound HTTP (`relay`, `cluster_test_relay`, remote `https:` `upstream-mcp`, SSE callback endpoints, metadata discovery) through `sendPinnedRelayHttp`:
   - Require `https:` on port `443` only; disable redirects (or re-resolve, re-validate, and re-pin every hop); preserve TLS SNI and cert verification against the original hostname; enforce `10s` timeout and `1 MiB` streamed response cap.
   - Decode resolved IPs numerically and deny: RFC 1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), **Tailscale CGNAT (`100.64.0.0/10`) and ULA (`fd7a:115c:a1e0::/48`)**, loopback (`127.0.0.0/8`, `::1/128`), link-local (`169.254.0.0/16`, `fe80::/10`), IPv6 ULA (`fc00::/7`), unspecified (`0.0.0.0/8`, `::/128`), IPv4-mapped IPv6 (`::ffff:0:0/96`), NAT64 (`64:ff9b::/96`), Docker bridge/host gateway (including DSM `5000`/`5001`), and sidecar container IPs.
   - `cluster_test_relay` returns **only** `{ ok, httpStatus?, errorClass?, latencyMs }` — never raw response headers or bodies.
4. **Container & tunnel hardening (`deploy/nomsod-mini/docker-compose.yml`):**
   - `nomsod-mini`: `mem_limit: 512m`, `memswap_limit: 512m`, `cpuset: "3"`, `cpu_shares: 256` *(substitutes for `cpus: "1.0"`, since `KKSM2`'s `4.4.302+` kernel lacks CPU CFS quota)*, `ulimits: { nproc: 64, nofile: { soft: 1024, hard: 2048 } }` *(substitutes for `pids_limit: 64`, since `PidsLimit=false`)*, `user: "10001:10001"`, `NODE_OPTIONS=--max-old-space-size=256`, `MALLOC_ARENA_MAX=2`, `UV_USE_IO_URING=0`.
   - `nomsod-mini-tunnel`: `mem_limit: 128m`, `memswap_limit: 128m`, `cpuset: "3"`, `cpu_shares: 128`, `ulimits: { nproc: 64, nofile: { soft: 1024, hard: 2048 } }`, distinct non-root UID/GID (e.g. `10002:10002`, so host-UID-scoped `RLIMIT_NPROC` is isolated from `nomsod-mini`), metrics/admin listener disabled.
   - Both containers: `read_only: true`, `tmpfs: [/tmp:rw,noexec,nosuid,nodev,size=32m]`, `cap_drop: [ALL]` *(verified all `Cap*` bitmasks `0`)*, `security_opt: [no-new-privileges:true]`, AppArmor active *(note: Docker `24.0.2` on Synology kernel `4.4.302+` does not expose `seccomp`)*, Docker JSON log rotation (`max-size: 10m`, `max-file: 3`), dedicated bridge `nomsod_mini_net`, zero published host `ports:`, zero Docker socket mount, single writable mount `/volume1/docker/nomsod-mini/data:/data:rw` (`nosuid,nodev`).
   - Host egress script `deploy/nomsod-mini/egress-firewall.sh` (`DOCKER-USER` `iptables`, with `--dry-run` and `--remove`) drops forwarding from `nomsod_mini_net` to RFC 1918, `100.64.0.0/10`, `169.254.0.0/16`, `172.16.0.0/12`, `fc00::/7`, `fe80::/10`, and host gateway (allowing established/related traffic and DNS port 53 if required).
   - Fail-closed startup guard: abort `nomsod-mini` if any `NOMSOD_WORKERS_*` env var or Workers dashboard token is set.
5. **Storage Quota Ledger (`src/mini/storage-quota.ts`):** Per-cluster `{ usedBytes, reservedBytes, fileCount }` lazily hydrated via `lstat` walk under `/data/tenants/<clusterId>` (enforcing `path.resolve(base, key).startsWith(base + path.sep)`, `realpath` containment, and rejecting symlinks via `O_NOFOLLOW`), cleaning orphaned `*.tmp` files at boot, rounding each file up to `4,096`-byte blocks, enforcing `maxStorageBytes` (`524_288_000`) and `maxFiles` (`10_000`), and aborting/unlinking streaming writes immediately on overflow.
6. **HTTP Security Headers & Boot-Config Escaping:**
   - Every HTML, API, RPC, auth, and export response emits `Cache-Control: private, no-store`, `Pragma: no-cache`, `X-Content-Type-Options: nosniff`, and `X-Frame-Options: DENY`.
   - CSP on HTML pages: `default-src 'self'; style-src 'nonce-<styleNonce>'; script-src 'nonce-<scriptNonce>'; object-src 'none'; connect-src 'self'; img-src 'self'; font-src 'self'; media-src 'none'; worker-src 'none'; manifest-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'` (or external static `style-src 'self'`; zero `'unsafe-inline'`/`'unsafe-eval'` in `script-src`, never emit `Service-Worker-Allowed`).
   - `<script id="nomsodBoot" type="application/json">` omits the `nonce` attribute, escapes `<` (`\u003c`), `>` (`\u003e`), `&` (`\u0026`), `/` (`\u002f`), `\u2028`, and `\u2029`, and is parsed strictly via `JSON.parse(el.textContent)` + schema validation. Never store tokens or `apiBase` overrides in `localStorage`/`sessionStorage`.

### 6.3 `accessMode` Truth Table & Toolset Ceiling (`src/mini/mini-policy.ts`)

| Operation Group | Owner (`/portal` & MCP) | Admin (`admin-mini` / `/admin-rpc`) when `managed` | Admin when `on-demand` (unexpired) | Admin when `disabled` (or expired `on-demand`) |
| :--- | :---: | :---: | :---: | :---: |
| Account / containment (`list_users` meta, `get_user`, `list_clusters`, `create_user_invite`, `set_user_status`, `reset_user_sub`, `create_cluster`, `set_cluster_status`, `set_cluster_quotas`, `revoke_device`) | Own clusters list & device revoke only | Allowed | Allowed | **Allowed** |
| Downgrade `accessMode` (`managed -> on-demand/disabled`, revoke grant) | Allowed | Allowed | Allowed | Allowed (no-op) |
| Upgrade `accessMode` / grant `on-demand` (`<= 24h`) | **Allowed** (`/portal` only) | **Denied (`403`)** *(KKSM2 local CLI override only)* | **Denied (`403`)** | **Denied (`403`)** |
| Cluster data-plane reads/actions (`cluster_*`, `mini.invoke`, `create_export_ticket`, `create_enroll_token`) | Allowed (when `effectiveStatus === "active"`) | Allowed | Allowed | **Denied (`403 access_mode_denied`)** |
| `windows.autologon`, `agent.reload_runtime`, `agent.rollback_runtime`, `reload_runtime`, `rollback_runtime`, `runtime_status` | **Denied** | **Denied** | **Denied** | **Denied** |

Effective MCP toolsets are the intersection of client-requested `?tools=`/`?toolsets=` with the server-side Mini ceiling (`all`/`*` cannot widen). Allowed owner groups in v2.1: `device-info`, `filesystem`, `browser`, `desktop`, `commands-runtime`, `cluster-context` (including policy/skill updates scoped strictly to own cluster), `relay` (pinned HTTPS SSRF check), remote `https:` `upstream-mcp` only. `support` and `ssh-targets` remain disabled (`404`/denied) in v2.1.

## 7. Unified UI Surfaces, Launcher & Canonical Route Parity

### 7.1 Four Parameterized Surfaces

- **`main`** (Main origin: `GET /` Home Launcher when authenticated, unauthenticated `GET /` still serves `200` `renderLoginPage` with `x-frame-options: DENY`; `GET /main` and alias `GET /dashboard` render the 7-tab console): `apiBase = "/dashboard/api"`, `loginUrl = "/dashboard/login"`, `logoutUrl = "/dashboard/logout"`, `showMain = true`, `showWorkers = true`.
- **`main-mini-proxy`** (Main origin: `GET /mini`, `GET /mini/<userId>`, `GET /mini/<userId>/<clusterId>`): **Plain-text (`textContent`) lifecycle control panel only** (`Decision 1a`) — shows user summary, status pills, cluster list, device counts, and step-up-confirmed lifecycle actions (Invite User, Suspend/Resume/Revoke User or Cluster, Create Cluster, Reset `google_sub`, Revoke Device, Downgrade `accessMode`), plus a direct link to open `https://admin-mini.nomsod.net/u/<userId>/c/<clusterId>` for inspecting 7-tab content.
- **`mini-admin`** (`https://admin-mini.nomsod.net/`: Launcher showing Mini Users only; `/u/<userId>` & `/u/<userId>/c/<clusterId>`: reused 7-tab dashboard + cluster switcher strip + inline Admin bar): `apiBase = "/admin/api/users/<userId>/clusters/<clusterId>"`, `loginUrl = "/admin/login"`, `logoutUrl = "/admin/logout"` (clears server session + redirects same-origin `/cdn-cgi/access/logout`), `showMain = false`, `showWorkers = false`.
- **`mini-portal`** (`https://mini.nomsod.net/portal`, `/portal/c/<clusterId>`): Reused 7-tab dashboard + caller's own cluster switcher strip (including suspended badges, clean empty state when `defaultClusterId === null`, explicit "Set as default", and owner-only `accessMode` / `on-demand` grant control). No global launcher, no other users, no `Main`, no `Workers`. `apiBase = "/portal/api/clusters/<clusterId>"`, `loginUrl = "/portal/login"`, `logoutUrl = "/portal/logout"`.

### 7.2 Shared Shell Rules, Launcher Latency & Existing Tests

- **Client module integrity:** Extract stateless templates/helpers to `src/dashboard-ui/` while keeping `DASHBOARD_CLIENT_SCRIPT === CORE + MODALS + ACTIVITY_AND_INSTALL + VIEWS` (so `tests/phase14-dashboard-client-modules.test.ts` stays green), classic non-module JS, parsing `nomsodBoot` defensively inside `CORE` with `main` defaults, replacing all 23 hardcoded `"/dashboard/api/..."` `fetch()` calls with `apiUrl(path)` (strictly asserting leading `/` and no `..`), keeping `openClusterSyncModal` defined (gated off by `boot.capabilities`), filtering all tab actions and `⌘K` palette entries via `boot.capabilities`, and emitting Launcher and Admin-bar JS in separate non-concatenated `<script nonce="...">` blocks only where used.
- **Full-page cluster navigation:** Switching between clusters uses standard `<a href="...">` full-page navigation (guaranteed clean in-memory state reset, fresh CSP nonces, fresh server-verified `nomsodBoot`, zero cross-cluster async render races).
- **Deep-link login return-to:** `renderLoginPage` forwards current `pathname + search` via `<loginUrl>?next=...`, stored inside HMAC-signed OAuth `state` and validated on both entry and callback (must start with a single `/`, no `//` or backslash, matching the surface's allowed prefix, excluding login/logout routes to prevent loops). Default fallback stays `/` on Main (preserving OAuth `302 -> /` tests), `/` on `admin-mini`, and `/portal` on `mini-portal`.
- **Non-blocking Main Launcher:**
  - `Main` card renders immediately (`< 50 ms`) from local in-process state embedded in `nomsodBoot`.
  - Independent endpoints `/dashboard/api/launcher/workers` and `/dashboard/api/launcher/mini` (or non-blocking stale-while-revalidate snapshot with `state: "ok" | "stale" | "loading" | "offline" | "unconfigured"`) run behind single-flight deduplication and a `10s` negative cache.
  - Workers refresh probes ranked candidates **concurrently** under a single `AbortSignal.timeout(1_200)` wall-clock cap while selecting the highest-ranked healthy target.
  - Mini probe enforces `AbortSignal.timeout(3_000)`; when unconfigured or offline, `Main` and `Workers` remain unaffected and an inline banner links to `https://admin-mini.nomsod.net`.
- **Main `overview` & alerts isolation:** Route `list_computers`, `ping_device`, `GET /jobs`, `GET /dashboard/api/overview`, `Devices` tab counts, offline alert evaluators, and `Workers` through one typed node-scope selector. Store federated Mini inventory in a separate, asynchronously polled read-only snapshot cache structurally tagged with `deviceKind: "mini"` (never merged into Main's mutable `core` map).
- **Install tab parity:** Driven solely by `nomsodBoot` (`installMode: "main" | "mini"`, `agentDownloadReady: boolean`, `miniPublicBaseUrl: "https://mini.nomsod.net"`, `mcpUrl`) — **never** derived from `window.location.origin`. `POST <apiBase>/enroll` returns `{ token, expiresAtMs, clusterId, wsUrl: "wss://mini.nomsod.net/agent", manifestUrl, downloadUrl, sha256, agentVersion, minAgentVersion, nodeMinVersion: "22", mcpUrl }`. Rendered POSIX `sh` and PowerShell snippets verify SHA-256 and pass `nme_*` via environment variable or stdin (never persistent argv). Until S5 ships the bundle, `agentDownloadReady: false` displays a clean build-pending notice.

### 7.3 Canonical 24-Route + Lifecycle Parity Matrix

Every cluster-scoped route on `mini-admin` and `main-mini-proxy` verifies `cluster.ownerUserId === userId` inside `nomsod-mini` (`404` on mismatch). Every mutating route requires `isSameOriginAction(req, url, true, configuredPublicBaseUrl)` (`Content-Type: application/json`, fail-closed when both `Origin` and `Sec-Fetch-Site` are absent).

| Baseline / New Route (relative to surface prefix) | `main` | `main-mini-proxy` (lifecycle only) | `mini-admin` (full 7-tab) | `mini-portal` (owner) | `mini.admin.*` RPC |
| :--- | :---: | :---: | :---: | :---: | :--- |
| `GET /overview` | Yes | **404** (summary in `/users/:u`) | Yes *(gated)* | Yes | `cluster_overview` |
| `GET /session`, `POST /session/status` | Yes | 404 | Yes *(gated)* | Yes | `cluster_get_session`, `cluster_set_session_status` |
| `GET /memory`, `GET /policy`, `GET /skill` | Yes | 404 | Yes *(gated)* | Yes | `cluster_get_memory`, `cluster_get_policy`, `cluster_get_skill` |
| `GET /backups`, `GET /activity` | Yes | 404 | Yes *(gated)* | Yes | `cluster_list_backups`, `cluster_list_activity` |
| `POST /upstream-mcp/toggle`, `/relay/toggle`, `/relay/test` | Yes | 404 | Yes *(gated)* | Yes | `cluster_toggle_upstream`, `cluster_toggle_relay`, `cluster_test_relay` |
| `POST /enroll` | Yes | 404 | Yes *(gated)* | Yes | `create_enroll_token` |
| `POST /device/revoke` | N/A | Yes *(containment)* | Yes *(containment)* | Yes | `revoke_device` |
| `POST /export` -> hidden-form streaming `.tar.gz` | N/A | 404 *(use `admin-mini`)* | Yes *(gated)* | Yes *(own)* | `create_export_ticket` + `GET /admin-rpc/exports/:ticketId` |
| `POST /access-mode` | N/A | Downgrade only | Downgrade only | Downgrade & grant (`<= 24h`) | `set_cluster_access_mode` |
| `POST /default` (set `defaultClusterId`) | N/A | N/A | N/A | Yes | N/A |
| `GET /ssh-mesh`, `POST /ssh-mesh/revoke` | Yes | **404** | **404** | **404** | Disabled |
| `GET/POST /ssh-targets*` (5 routes) | Yes | **404** | **404** | **404** | Disabled (v2.1) |
| `POST /support/{create,rename,revoke}` | Yes | **404** | **404** | **404** | Disabled (v2.1) |
| `POST /cluster/sync-repos`, `POST /incidents/archive` | Yes | **404** | **404** | **404** | Disabled |
| User/cluster admin wrappers: `GET /users`, `POST /users`, `GET /users/:u`, `POST /users/:u/status`, `POST /users/:u/reset-sub`, `GET /users/:u/clusters`, `POST /users/:u/clusters`, `POST /users/:u/clusters/:c/status`, `POST /users/:u/clusters/:c/quotas` | N/A | Yes *(containment)* | Yes *(containment)* | `GET /portal/api/clusters` only | `list_users`, `create_user_invite`, `get_user`, `set_user_status`, `reset_user_sub`, `list_clusters`, `create_cluster`, `set_cluster_status`, `set_cluster_quotas` |

*(Note: `*(gated)*` denotes operations requiring `accessMode === "managed"` or unexpired `on-demand` grant; `GET /overview` & other 7-tab reads remain available directly on `https://admin-mini.nomsod.net` under CF Access + Google OAuth and also respect the same `accessMode` check.)*

## 8. One-Way Ed25519 Admin Bridge & Streaming Export

- **Edge gate:** `POST https://mini.nomsod.net/admin-rpc` and `GET https://mini.nomsod.net/admin-rpc/exports/<ticketId>` require a Cloudflare Access Service Token **in addition to** Ed25519 signing.
- **Headers:** `X-Nomsod-Admin-Key-Id`, `X-Nomsod-Admin-Ts` (Unix ms, max skew **`±30_000 ms`**), `X-Nomsod-Admin-Nonce` (`>= 16` URL-safe random bytes), `X-Nomsod-Admin-Sig` (base64url Ed25519), supporting multiple active `keyId` entries for zero-downtime key rotation.
- **Canonical Request Preimage (computed over raw request bytes before JSON parsing):**
  `NOMSOD-ADMIN-RPC-REQ-V1\n{METHOD}\n{PATH}\n{HOST}\n{keyId}\n{ts}\n{nonce}\n{sha256Hex(rawBody)}`
- **Canonical Response Envelope (verified by Main):**
  `NOMSOD-ADMIN-RPC-RESP-V1\n{keyId}\n{ts}\n{reqNonce}\n{sha256Hex(payloadJson)}`
- **Replay, rate, size & timeout guards:** Persistent `(kid, nonce)` store (`/data/admin-rpc-nonces.json`, TTL `120s`, hard cap + pruning), split rate limiters (pre-auth per-IP `30 req/min`, post-auth per-`keyId` `180 req/min`), socket-level `1,048,576`-byte (1 MB) request/response cap, and RPC timeout clamped to `<= 85_000 ms`.
- **Federation RPCs (in addition to Section 7.3 `mini.admin.*` ops):** `mini.list_clusters`, `mini.list_devices` (emitting `formatMiniDeviceId` descriptors with `deviceKind: "mini"`), and `mini.invoke` (requires `effectiveClusterStatus === "active"` and permitted `accessMode`; blocks `windows.autologon`, `agent.reload_runtime`, `agent.rollback_runtime`).
- **Audit trail & redaction:** Every post-auth action appends a hash-chained record (`prevHash` / `entryHash`) to `/data/audit/admin-rpc.jsonl` (or `admin-actions.jsonl`) capturing `authChannel` (`"main-ed25519" | "mini-admin-cf" | "kksm2-cli"`), `keyId?`, `claimedActorEmail`, and DB-derived canonical `targetUserId`, `targetOwnerId`, and `clusterId`. Admin data-plane reads, exports, enroll-token mints, and `kksm2-cli` overrides are also appended to the tenant's owner-visible `/data/tenants/<clusterId>/audit/` log. Centralized redaction strips `nme_*`, `nmd_*`, cookies, `Authorization`, and relay secret headers from all logs, responses, and errors.
- **Two-Step Streaming Cluster Export (replaces inline JSON export):**
  1. `POST /admin-rpc` op `mini.admin.create_export_ticket` (JSON `< 1 KB`) enforces `accessMode`, quota of `1` concurrent export per cluster (`2` globally), and returns `{ ticketId, downloadPath: "/admin-rpc/exports/<ticketId>", filename: "<clusterId>-<YYYYMMDDTHHmmssZ>.tar.gz", expiresAtMs }` (`>= 256`-bit random single-use ticket, TTL `60–120s`, bound to `(clusterId, claimedActorEmail, keyId)`).
  2. `GET /admin-rpc/exports/<ticketId>` requires Ed25519 request-signature headers (never query-string tokens), immediately flushes `Content-Type: application/gzip`, `Content-Disposition: attachment; filename="..."`, `Cache-Control: private, no-store`, and `X-Content-Type-Options: nosniff`, and streams a pure-TS POSIX tar through `node:zlib` `createGzip()` via `stream.pipeline()` with a `pinCount` lease, strict backpressure, and a trailing `manifest.json` containing per-entry SHA-256 digests. All credentials/secrets (OAuth/refresh tokens, `nme_*`, `nmd_*`, relay secret headers, upstream MCP secrets) are excluded. On mid-stream read error, call `res.destroy()` so the truncated gzip stream fails integrity verification on the client. Timeouts: `15–30s` TTFB, `60s` per-chunk idle, `15 min` total cap, with `AbortController` cleanup on disconnect.
  3. On `mini-admin` and `mini-portal`, browser downloads trigger natively (never `fetch().blob()`) via a CSRF-checked `POST .../export` minting a short-lived single-use download token submitted through a hidden `<form method="POST">` (compatible with `form-action 'self'`).

## 9. Agent-Only Bundled Packaging (Client Side)

- Build script `scripts/mini/build-agent-bundle.mjs` bundles `src/bootstrap/agent.ts` with `esbuild` (`platform: "node"`, `format: "esm"`, `minify: true`, `sourcemap: false`).
- **Excluded completely (verified by CI audit gate):** `src/mini/`, `src/dashboard-ui/`, `src/supervisor/`, `src/gateway/`, `src/bootstrap/supervisor.ts`, `src/bootstrap/mini.ts`, `.ts` sources, `.map` files, tests, `.env`, secrets, OAuth credentials, signing keys, and internal hostnames/Tailscale IPs.
- Installer scripts (`GET /install/windows.ps1` PowerShell 5.1+, `GET /install/unix.sh` POSIX `sh`) display explicit consent confirming connection to `https://mini.nomsod.net` and default `accessMode = "managed"`, pass `nme_*` via environment variable or stdin (never persistent argv) to `POST https://mini.nomsod.net/enroll/bootstrap`, verify `agent-bundle.tgz` SHA-256 against `manifest.json`, write restricted local config (`0600` POSIX / current-user ACL Windows) with `wss://mini.nomsod.net/agent` and safe defaults (no autologon bridge, no auto-approved elevation, CDP off unless enabled), and register per-user background auto-start.
- Additive `src/agent/` support: send `{ agentVersion, protocolVersion }` in `hello`; honor full-jitter exponential backoff (`1s–60s` transient, `30s–300s` on `4003 cluster_suspended`) and clean permanent halt on `4004 cluster_revoked`, `4005 device_revoked`, and `4009 agent_version_unsupported`.

## 10. Part 1 — Slice S1 Completed Contract (Reference)

Implemented and verified on `v0.4.147`:
- `src/shared/device-visibility.ts`: `formatMiniDeviceId` / `parseMiniDeviceId` (`^mini_[a-z0-9]{12}$`), two-pass `classifyDevice`, `filterAndSummarizeDevices` (default `["core", "ssh"]`, scoped `query` with `hiddenMatches` + passive `hint`, `clusterId` across all 4 categories, `hidden: { support, mini }`, clamped `limit`/`offset`), strict `parseIncludeQueryParam` (`400 invalid_include`), `selectFanoutDevices` + `mapWithConcurrency` (`online !== false`, ascending `deviceId` sort, cap `50`, concurrency `8`, `skippedByCategory`).
- `src/shared/protocol.ts`: optional `deviceKind`, `isSshTarget`, `isMiniNode`, `miniClusterId`, `miniClusterSlug`, `miniAccessMode`, `nodeRole` on `DeviceDescriptor`.
- `src/gateway/tools/device-info.ts`, `src/gateway/mcp.ts`, `src/supervisor/control-http-server.ts`, `src/supervisor/public-http-server.ts`: progressive disclosure on `list_computers`, strict `?include=` validation on `GET /devices` and `GET /jobs`, bounded `core`-only fan-out default.
- `tests/device-visibility.test.ts` (9 tests) and `tests/round14-gateway.test.ts`.

## 11. Implementation Roadmap (`S1`–`S5`, Optional `S6`)

| Slice | Deliverables | Primary Acceptance Gate |
| :--- | :--- | :--- |
| **S1** *(Done)* | Progressive disclosure + fan-out guards on Main. | 116/116 test files green (verified). |
| **S2** *(Done)* | `src/shared/mini-types.ts`, `src/shared/mini-contracts.ts`, `src/mini/tenant-registry{,-clusters,-store}.ts`, `src/mini/tenant-hub.ts`, `src/mini/tenant-manager.ts`, `src/mini/storage-quota.ts`, `src/mini/mini-policy.ts`, `src/mini/runtime-guard.ts`, layer rules in `tests/architecture-guard.test.ts`, plus `tests/mini-core.test.ts` (17 tests). | Verified (`117/117` files) + early `node:22-bookworm-slim` (`v22.24.0`) smoke test on `KKSM2` passed 8/8 checks (`CpuCfsQuota=false` & `PidsLimit=false` recorded in Section 2.1 / 6.2). |
| **S3a** *(Done)* | `src/mini/jwt-jwks.ts`, `src/mini/mini-oauth{,-store,-helpers}.ts`, `src/mini/audit-log.ts`, `src/mini/streaming-export.ts`, `src/mini/mini-ssrf.ts`, `src/mini/server{,-helpers}.ts`, `src/bootstrap/mini.ts`, `package.json` `mini` / `mini:built`, plus `tests/mini-s3a.test.ts` (12 tests). | Verified (`typecheck` 0, `build` 0, `118/118` test files, `784 passed`, `2 skipped`). |
| **S3b** *(Done)* | Pure `src/dashboard-ui/` extraction (`styles.ts`, `html.ts`, `client{,-core,-modals,-activity-and-install,-views}.ts`) re-exported by 7 thin shims under `src/supervisor/dashboard-*.ts`, `MiniBootConfigSchema` / `serializeSafeBootJson` `#nomsodBoot`, `apiUrl(path)` refactor (zero literal `/dashboard/api/`), per-request nonce CSP (zero inline `style="..."` attrs), `src/mini/{ui-shared,cluster-store-fs,cluster-api}.ts`, `src/mini/admin-ui{,-client}.ts` (`admin-mini.nomsod.net`), `src/mini/tenant-portal{,-client}.ts` (`mini.nomsod.net/portal*`), `dataDir`/`tenantsRoot` on `MiniServerContext`, `readTenantOwnerVisibleEvents` on `MiniAuditHub`, wired in `src/bootstrap/mini.ts`, plus `tests/mini-s3b.test.ts` (4 suites). | Verified (`typecheck` 0, `build` 0, `tests/mini-s3b.test.ts` 4/4, `tests/phase14-dashboard-client-modules.test.ts` 2/2, `tests/architecture-guard.test.ts` 7/7; full suite `118/119` passed with 1 transient Windows temp-dir `EBUSY` cleanup flake in unrelated `tests/guardian-fallback-probe.test.ts`, which passed `1/1` on rerun — `788 passed`, `2 skipped` across all `119` files). |
| **S4** *(Done)* | `src/shared/mini-admin-crypto.ts` (PEM/base64url Ed25519 keyring, canonical `NOMSOD-ADMIN-RPC-REQ-V1` / `RESP-V1`), `src/mini/admin-rpc{,-nonces,-ops,-data-ops}.ts` (raw-byte Ed25519 `±30s`, optional CF Access Service Token, persistent `(keyId, nonce)` store, split pre/post-auth rate limits, 1 MB cap, all 27 ops, streaming export ticket, owner-visible audit mirroring; wired optionally in `src/bootstrap/mini.ts`), `src/supervisor/mini-federation.ts` (isolated async read-only snapshot cache, `excludeMiniDevices` / `selectScopedMainDevices`; wired optionally in `src/supervisor/main.ts`), `src/supervisor/dashboard-launcher.ts` (non-blocking Main Home Launcher on `GET /`, `/main` & `/dashboard` alias, `/dashboard/api/launcher/workers` parallel `1_200ms` & `/launcher/mini` `3_000ms` with single-flight + `10s` negative cache), `src/supervisor/dashboard-mini-proxy{,-client}.ts` (plain-text `textContent` `/mini/*`, strict per-request nonce CSP, lifecycle-only `/mini/api/*` with `404` on data-plane routes, deep-link to `admin-mini.nomsod.net`), safe `?next=` forwarding in `src/gateway/oauth{,-google}.ts`, updated legacy expectations in `tests/{phase3-dashboard,phase26-audit-remediation,support-mode}.test.ts`, plus `tests/mini-s4.test.ts` (6 tests). | Verified (`typecheck` 0, `build` 0, `tests/mini-s4.test.ts` 6/6, `tests/architecture-guard.test.ts` 7/7; full suite `117/120` passed followed by `3/3` (`47/47`) rerun after updating 2 legacy assertions in `tests/phase26-audit-remediation.test.ts` and `tests/support-mode.test.ts` plus clearing 1 parallel-load `5000ms` timeout flake in `tests/mini-core.test.ts` — `794 passed`, `2 skipped` across all `120` files). |
| **S5** *(Code Complete — KKSM2 staging deploy pending)* | `scripts/mini/build-agent-bundle.mjs` (`esbuild` ESM/Node 22 minified bundle without sourcemaps, `forbidServerModulesPlugin`, deterministic POSIX ustar `agent-bundle.tgz` + `manifest.json`, `--audit-only` CI gate + `node --check`), additive `src/shared/protocol.ts` (`AgentHello.agentVersion`/`protocolVersion`, `MiniAgentHello`, `GatewayWelcome`), `src/agent/connection-recovery.ts` (`AGENT_PROTOCOL_VERSION`, `AGENT_CLOSE_CODES`, `fullJitterBackoffMs`, `classifyGatewayCloseCode`, `ReconnectScheduler.getAttempt`), `src/agent/main.ts` (`NOMSOD_MINI_MODE=1`, bundled `worker-bundle.mjs` auto-detection, strict `hello` + `welcome`, `4003` slow jitter `30s–300s`, `4004`/`4005`/`4009` permanent halt surviving sleep/wake, `unexpected-response` `X-Nomsod-Close-Code` / `Retry-After`), `src/mini/install-handler.ts` (`renderMiniWindowsInstallerPs1`, POSIX `renderMiniUnixInstallerSh`, `createMiniInstallHandler`, `readMiniAgentBundleManifestSync`), dynamic `agentBundleDir` / `agentDownloadReady` / `getAgentBundleManifest()` across `src/mini/{server,admin-ui,tenant-portal,cluster-api}.ts` & `src/bootstrap/mini.ts`, `src/mini/kksm2-cli.ts` + `scripts/mini/kksm2-cli.mjs` (`status`, `list-users`, `override-access-mode`, `set-user-status`, `set-cluster-status`, `verify-audit`, `keygen` with `authChannel: "kksm2-cli"` dual audit mirroring), `deploy/nomsod-mini/{Dockerfile,docker-compose.yml,.env.example,egress-firewall.sh,README.md}` (kernel `4.4.302+`-safe `cpuset` + `cpu_shares` + `ulimits.nproc` with distinct UIDs `10001`/`10002`, zero host ports), `package.json` `mini:{build-agent,audit-agent,cli,cli:built}`, plus `tests/mini-s5.test.ts` (7 tests). | Local checks verified (`typecheck` 0, `build` 0, `mini:build-agent` & `mini:audit-agent` OK: `141,152` bytes, `sha256:06a86fb0973d...0088`, `node --check` passed on `agent-bundle.mjs` `127,034` B & `worker-bundle.mjs` `345,936` B, PowerShell 5.1 AST + Git Bash `bash -n` passed on `unix.sh` & `egress-firewall.sh`, `egress-firewall.sh --apply --dry-run` OK, `kksm2-cli` built smoke OK; `tests/mini-s5.test.ts` 7/7, `tests/architecture-guard.test.ts` 7/7; full suite `120/121` passed with 1 parallel-load `5000ms` timeout flake in unrelated `tests/round16-gateway-browser.test.ts`, which passed `12/12` on rerun — `801 passed`, `2 skipped` across all `121` files). Pending: Docker build/boot on `KKSM2` within `512m` / `512m` memswap and live E2E smoke test on both origins (`mini.nomsod.net` & `admin-mini.nomsod.net`). |
| **S6** *(Optional)* | Multi-user cluster sharing (`memberships[]` `role: "member"` CRUD, full `owner` vs. `member` RBAC matrix, per-member RPC teardown, optional transfer ownership, metadata-only agent-dialed SSH targets). | Cross-member RBAC matrix & owner-suspend blast-radius tests. |

## 12. Honest Limitations & Operational Notes

- **Availability tied to `KKSM2` & site uplink:** If `KKSM2` restarts or loses power/internet, all Mini clusters pause until recovery. Mitigate with UPS and automated encrypted off-box backup of `/volume1/docker/nomsod-mini/data` (e.g., to `KKSM1`) plus periodic off-box anchoring of the audit hash-chain head.
- **Client-side Agent trust boundary:** Gateway, UI, auth, and server code never leave `KKSM2`, so end users cannot inspect server logic or bypass the kill-switch. Minifying the `esbuild` Agent bundle strips server modules and deters casual viewing, but cannot hide secrets or stop determined inspection of local Agent behavior — hence zero secrets or internal endpoints are ever baked into the bundle.
- **Bandwidth hairpin:** Large `transfer_file` chunks and desktop/browser screenshots traverse `KKSM2`'s upload link via Cloudflare Tunnel.
- **Centralized hosting disclosure:** Because Mini tenants' Memory, Global Policy, Skills, and Sessions reside on `KKSM2`, invited users should be informed upfront (with self-service `.tar.gz` export available anytime in `/portal`).

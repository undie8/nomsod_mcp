# Nomsod Mini Deployment Runbook (Synology DS920+)

This folder contains the standalone container stack, firewall script, and environment template for **Nomsod Mini** (`docs/NOMSOD-MINI-SPEC.md` v2.1). Existing services on the host and live Main runtime are untouched.

## 1. Host Baseline & Kernel Constraints

- Base image pinned to `node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070` (`node v22.24.0`).
- Tunnel sidecar image pinned to `cloudflare/cloudflared@sha256:cfe98613e211b393c5dd7dfd7adc4d302a16d87d7601b5f193edf343cc1e0254` (`cloudflared 2026.12.0`).
- Kernel `4.4.302+ x86_64` / Docker `24.0.2` omits two cgroup v1 controllers:
  - `CpuCfsQuota=false`: do **not** add `cpus:`. CPU isolation uses `cpuset: "3"` plus `cpu_shares` (`256` Mini, `128` tunnel).
  - `PidsLimit=false`: do **not** add `pids_limit:`. Process limits use `ulimits.nproc: 64` with **distinct UIDs** (`10001:10001` for `nomsod-mini`, `10002:10002` for `nomsod-mini-tunnel`).
- Both containers run `read_only: true`, `cap_drop: [ALL]`, `security_opt: ["no-new-privileges:true"]`, strict `mem_limit` / `memswap_limit` (`512m` / `128m`), bounded `tmpfs`, and **zero published host ports**.
- Health probe hits `GET http://127.0.0.1:3220/healthz`.

## 2. Two-Origin Cloudflare Tunnel & Access Setup

Use one dedicated Cloudflare Tunnel (`CF_TUNNEL_TOKEN`) with **two** public hostnames forwarding to the same internal service `http://nomsod-mini:3220` (Mini distinguishes hostnames via `Host`):

1. `https://mini.nomsod.net` -> `http://nomsod-mini:3220`
   - Serves `/portal*`, `/c/mini_<12hex>/mcp`, `/mcp`, OAuth/OIDC metadata & endpoints, `WS /agent`, `POST /enroll/bootstrap`, `/install/*`, and Ed25519-signed `/admin-rpc*`.
   - Optional extra defense: attach a Cloudflare Access Service Token policy solely on `https://mini.nomsod.net/admin-rpc*` and set matching `NOMSOD_MINI_ADMIN_RPC_CF_CLIENT_ID` + `NOMSOD_MINI_ADMIN_RPC_CF_CLIENT_SECRET` on both Main and Mini.
2. `https://admin-mini.nomsod.net` -> `http://nomsod-mini:3220`
   - Serves the standalone `mini-admin` console only.
   - Protect the **entire** hostname with a Cloudflare Access self-hosted app restricted to the admin email allowlist; copy the team domain into `NOMSOD_MINI_CF_TEAM_DOMAIN` and the Audience tag into `NOMSOD_MINI_CF_ACCESS_AUD`.
3. Create a **separate** Google OAuth web client for Mini with redirect URIs registered for both origins (`/oauth/google/callback` on `mini.nomsod.net` and `/admin/google/callback` on `admin-mini.nomsod.net`).

## 3. Ed25519 Keypair Generation & Zero-Downtime Rotation

Admin RPC uses **two independent** Ed25519 key pairs:
- **Main caller key pair** (signs outgoing HTTP requests from Main -> Mini).
- **Mini server key pair** (signs outgoing JSON response envelopes from Mini -> Main).

Generate raw single-line base64url pairs with the built-in CLI (run twice with distinct IDs):

```bash
npm run mini:cli -- keygen --key-id main-20261213
npm run mini:cli -- keygen --key-id mini-20261213
```

Wire the keys as follows:

| Side | Variable | Value |
| --- | --- | --- |
| Mini `.env` | `NOMSOD_MINI_ADMIN_RPC_PUBLIC_KEYS` | `main-20261213=<MAIN_PUBLIC_KEY>` |
| Mini `.env` | `NOMSOD_MINI_ADMIN_RPC_SERVER_KEY_ID` | `mini-20261213` |
| Mini `.env` | `NOMSOD_MINI_ADMIN_RPC_SERVER_PRIVATE_KEY` | `<MINI_PRIVATE_KEY>` |
| Main `.env` | `NOMSOD_MINI_RPC_BASE_URL` | `https://mini.nomsod.net` |
| Main `.env` | `NOMSOD_MINI_ADMIN_URL` | `https://admin-mini.nomsod.net` |
| Main `.env` | `NOMSOD_MINI_ADMIN_RPC_KEY_ID` | `main-20261213` |
| Main `.env` | `NOMSOD_MINI_ADMIN_RPC_PRIVATE_KEY` | `<MAIN_PRIVATE_KEY>` |
| Main `.env` | `NOMSOD_MINI_ADMIN_RPC_SERVER_PUBLIC_KEYS` | `mini-20261213=<MINI_PUBLIC_KEY>` |

**Zero-downtime rotation (Main caller key):**
1. Generate `main-YYYYMMDD`.
2. Append it to Mini's `NOMSOD_MINI_ADMIN_RPC_PUBLIC_KEYS` (`main-old=<OLD>,main-YYYYMMDD=<NEW>`) and restart `nomsod-mini`.
3. Switch Main's `NOMSOD_MINI_ADMIN_RPC_KEY_ID` and `NOMSOD_MINI_ADMIN_RPC_PRIVATE_KEY` to `main-YYYYMMDD` and reload/restart Main.
4. Verify `/mini` on Main succeeds, then remove `main-old` from Mini's `NOMSOD_MINI_ADMIN_RPC_PUBLIC_KEYS` and restart `nomsod-mini`.

**Zero-downtime rotation (Mini server response-signing key):**
1. Generate `mini-YYYYMMDD`.
2. Append it to Main's `NOMSOD_MINI_ADMIN_RPC_SERVER_PUBLIC_KEYS` (`mini-old=<OLD>,mini-YYYYMMDD=<NEW>`) and reload/restart Main.
3. Switch Mini's `NOMSOD_MINI_ADMIN_RPC_SERVER_KEY_ID` and `NOMSOD_MINI_ADMIN_RPC_SERVER_PRIVATE_KEY` to `mini-YYYYMMDD` and restart `nomsod-mini`.
4. Verify `/mini` on Main verifies responses cleanly, then remove `mini-old` from Main's `NOMSOD_MINI_ADMIN_RPC_SERVER_PUBLIC_KEYS` and reload/restart Main.

## 4. Initial Staging Deploy Checklist

1. Prepare persistent directory with UID/GID `10001:10001` and strict mode:
   ```sh
   sudo mkdir -p /volume1/docker/nomsod-mini/data
   sudo chown -R 10001:10001 /volume1/docker/nomsod-mini/data
   sudo chmod 700 /volume1/docker/nomsod-mini/data
   ```
2. Copy `deploy/nomsod-mini/.env.example` to `.env`, set `chmod 600 .env`, and fill all required values (confirm **zero** `NOMSOD_WORKERS_*` variables).
3. Confirm the pinned `cloudflare/cloudflared` `@sha256` digest in `docker-compose.yml` is present on the host (currently `2026.12.0`, `@sha256:cfe98613e211b393c5dd7dfd7adc4d302a16d87d7601b5f193edf343cc1e0254`).
4. Build and start:
   ```sh
   /usr/local/bin/docker compose -f deploy/nomsod-mini/docker-compose.yml up -d --build
   ```
5. Preview and apply bridge egress firewall (optionally repeating `--allow-dns <resolver-ip>`):
   ```sh
   sh deploy/nomsod-mini/egress-firewall.sh --apply --dry-run
   sudo sh deploy/nomsod-mini/egress-firewall.sh --apply
   ```
   Schedule re-application on boot (Synology Task Scheduler triggered on Boot-up after Docker starts) because iptables rules do not persist across DSM reboots.
6. Smoke-check health and bundle endpoints:
   ```sh
   /usr/local/bin/docker inspect --format '{{.State.Health.Status}}' nomsod-mini
   curl -fsSI https://mini.nomsod.net/healthz
   curl -fsS https://mini.nomsod.net/install/manifest.json
   ```

## 5. Emergency Local Operations (`kksm2-cli`)

Read-only commands can run while `nomsod-mini` is live:

```sh
/usr/local/bin/docker exec nomsod-mini node scripts/mini/kksm2-cli.mjs status
/usr/local/bin/docker exec nomsod-mini node scripts/mini/kksm2-cli.mjs list-users
/usr/local/bin/docker exec nomsod-mini node scripts/mini/kksm2-cli.mjs verify-audit
```

Mutating commands reuse `TenantRegistry.open()` and fail closed while the server holds `registry.lock`. Stop `nomsod-mini` briefly, run the one-shot container with UID `10001:10001`, then start it again:

```sh
/usr/local/bin/docker stop nomsod-mini
/usr/local/bin/docker run --rm --user 10001:10001 \
  -v /volume1/docker/nomsod-mini/data:/data:rw \
  nomsod-mini:local node scripts/mini/kksm2-cli.mjs override-access-mode \
  --user usr_<12hex> --cluster mini_<12hex> --mode on-demand --ttl-hours 2 \
  --operator oncall --reason "Owner requested emergency recovery window"
/usr/local/bin/docker start nomsod-mini
```

Every `override-access-mode` and `set-cluster-status` call writes hash-chained audit entries tagged `authChannel: "kksm2-cli"` to both `/data/audit/admin-actions.jsonl` and `/data/tenants/<clusterId>/audit/owner-visible.jsonl`.

## 6. Encrypted Off-Box Backup, Restore & Audit Head Anchoring

1. **Snapshot consistently:** stop `nomsod-mini` briefly (or take a btrfs read-only snapshot of `/volume1/docker/nomsod-mini/data`).
2. **Verify audit chains & anchor head hashes** to an independent off-box log/password-manager note:
   ```sh
   /usr/local/bin/docker run --rm --read-only --user 10001:10001 \
     -v /volume1/docker/nomsod-mini/data:/data:ro \
     nomsod-mini:local node scripts/mini/kksm2-cli.mjs verify-audit --json > audit-heads-$(date -u +%Y%m%dT%H%M%SZ).json
   ```
3. **Encrypt archive off-box** (prefer `age` for authenticated encryption, or `openssl enc -aes-256-cbc -pbkdf2 -salt` with a passphrase stored offline outside the NAS; do not store `.env` plaintext beside unencrypted backups):
   ```sh
   tar -C /volume1/docker/nomsod-mini -czf - data \
     | openssl enc -aes-256-cbc -pbkdf2 -salt -out nomsod-mini-data-$(date -u +%Y%m%dT%H%M%SZ).tar.gz.enc
   ```
4. **Restore drill:** stop `nomsod-mini`, decrypt into a staging directory, check `chown -R 10001:10001` and `chmod 700`, run `verify-audit`, swap into `/volume1/docker/nomsod-mini/data`, compare latest `headHash` against the anchored record, and start `nomsod-mini`.

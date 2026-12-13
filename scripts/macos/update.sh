#!/bin/sh
set -eu

ROOT=
MANIFEST_URL=
FORCE=0
SKIP_CUA_DRIVER=0
SKIP_SSH_MESH=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --force)
      FORCE=1
      ;;
    --skip-cua-driver)
      SKIP_CUA_DRIVER=1
      ;;
    --skip-ssh-mesh)
      SKIP_SSH_MESH=1
      ;;
    *)
      if [ -z "$ROOT" ]; then
        ROOT=$1
      elif [ -z "$MANIFEST_URL" ]; then
        MANIFEST_URL=$1
      fi
      ;;
  esac
  shift
done

MANIFEST_URL=${MANIFEST_URL:-https://mcp.nomsod.net/releases/latest/macos.json}

if [ -z "$ROOT" ]; then
  ROOT=$(cd "$(dirname "$0")/../.." && pwd)
fi

case "$MANIFEST_URL" in
  https://*) ;;
  *)
    echo "ERROR invalid manifest url (must use https://): $MANIFEST_URL" >&2
    exit 2
    ;;
esac

PUBLIC_BASE=${MANIFEST_URL%/releases/latest/macos.json}
if [ -z "$PUBLIC_BASE" ] || [ "$PUBLIC_BASE" = "$MANIFEST_URL" ]; then
  PUBLIC_BASE=https://mcp.nomsod.net
fi
case "$PUBLIC_BASE" in
  https://*) ;;
  *)
    echo "ERROR invalid public base url (must use https://): $PUBLIC_BASE" >&2
    exit 2
    ;;
esac

LOCK_DIR="$ROOT/data/update.lock"
LOG_DIR="$ROOT/data/logs"
LOG_FILE="$LOG_DIR/updater.log"
TMP=
BACKUP_DIR=
UPDATE_STARTED=0
UPDATE_COMMITTED=0
TUNNEL_DRAINED=0
HUB_LEASE_HELD=0
HAD_VERSION=0
CURRENT=0.0.0
mkdir -p "$LOG_DIR"

if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  # A crash or SIGKILL leaves the lock behind; reclaim it once its owner is gone or it is stale.
  LOCK_PID=$(cat "$LOCK_DIR/pid" 2>/dev/null || true)
  LOCK_AGE=$(( $(date +%s) - $(stat -f %m "$LOCK_DIR" 2>/dev/null || date +%s) ))
  if { [ -n "$LOCK_PID" ] && ! kill -0 "$LOCK_PID" 2>/dev/null; } || [ "$LOCK_AGE" -gt 3600 ]; then
    rm -rf "$LOCK_DIR"
    mkdir "$LOCK_DIR" 2>/dev/null || exit 0
  else
    exit 0
  fi
fi
echo $$ > "$LOCK_DIR/pid"

ensure_tunnel_running() {
  FORCE_RELOAD=${1:-0}
  TUNNEL_RESTORED=0
  TUNNEL_DOMAIN="gui/$(id -u)"
  TUNNEL_LABEL="com.nomsod.mcp.cloudflared"
  TUNNEL_PLIST="$HOME/Library/LaunchAgents/${TUNNEL_LABEL}.plist"
  [ -f "$TUNNEL_PLIST" ] || return 0
  IS_RUNNING=0
  if /bin/launchctl print "${TUNNEL_DOMAIN}/${TUNNEL_LABEL}" 2>/dev/null | grep -q 'state = running'; then
    IS_RUNNING=1
  fi
  if [ "$TUNNEL_DRAINED" = "1" ] || [ "$FORCE_RELOAD" = "1" ] || [ "$IS_RUNNING" -ne 1 ]; then
    TUNNEL_DRAINED=0
    if [ "$FORCE_RELOAD" = "1" ] && [ "$IS_RUNNING" -eq 1 ]; then
      /bin/launchctl bootout "${TUNNEL_DOMAIN}/${TUNNEL_LABEL}" >/dev/null 2>&1 || true
      WAIT=0
      while /bin/launchctl print "${TUNNEL_DOMAIN}/${TUNNEL_LABEL}" >/dev/null 2>&1 && [ "$WAIT" -lt 20 ]; do
        WAIT=$((WAIT + 1))
        sleep 0.25
      done
    fi
    /bin/launchctl bootstrap "$TUNNEL_DOMAIN" "$TUNNEL_PLIST" >/dev/null 2>&1 || true
    /bin/launchctl kickstart "${TUNNEL_DOMAIN}/${TUNNEL_LABEL}" >/dev/null 2>&1 || true
    TUNNEL_RESTORED=1
  fi
}

restore_tunnel_if_drained() {
  [ "$TUNNEL_DRAINED" = "1" ] || return 0
  ensure_tunnel_running 0
}

release_hub_update_lease() {
  MAX_ATTEMPTS=${1:-5}
  [ "$HUB_LEASE_HELD" = "1" ] || return 0
  UTILS_SCRIPT="$ROOT/scripts/release/release-utils.mjs"
  RELEASE_OK=0
  if [ -n "${NODE_BIN:-}" ] && [ -x "$NODE_BIN" ] && [ -f "$UTILS_SCRIPT" ]; then
    EMPTY_B64="e30="
    ATTEMPT=1
    while [ "$ATTEMPT" -le "$MAX_ATTEMPTS" ]; do
      REL_RESP=$("$NODE_BIN" "$UTILS_SCRIPT" control-call --runtime-root "$ROOT" --method POST --path /cluster/update-lease/release --body-base64 "$EMPTY_B64" --timeout 4000 2>/dev/null || true)
      RELEASE_OK=$(printf '%s' "$REL_RESP" | "$NODE_BIN" -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{try{const j=JSON.parse(d);const cfg=Number(j.json&&j.json.configuredPeers||0);const ok=j.status===200&&j.json&&j.json.ok===true&&(cfg<=0||(Number(j.json.peersNotified||0)+Number(j.json.legacyPeers||0))>=cfg);console.log(ok?"1":"0");}catch{console.log("0");}});' 2>/dev/null || echo 0)
      if [ "$RELEASE_OK" = "1" ]; then
        break
      fi
      if [ "$ATTEMPT" -lt "$MAX_ATTEMPTS" ]; then
        SLEEP_SEC=$ATTEMPT
        [ "$SLEEP_SEC" -gt 4 ] && SLEEP_SEC=4
        sleep "$SLEEP_SEC"
      fi
      ATTEMPT=$((ATTEMPT + 1))
    done
  fi
  HUB_LEASE_HELD=0
  if [ "$RELEASE_OK" != "1" ]; then
    log "WARN could not confirm cluster update lease release across peers after ${MAX_ATTEMPTS} attempt(s)"
  fi
}

cleanup() {
  STATUS=$?
  trap - EXIT HUP INT TERM

  restore_tunnel_if_drained
  release_hub_update_lease 2

  if [ "$UPDATE_STARTED" = "1" ] && [ "$UPDATE_COMMITTED" != "1" ]; then
    if [ -n "$BACKUP_DIR" ] && [ -d "$BACKUP_DIR" ]; then
      for bitem in "$BACKUP_DIR"/* "$BACKUP_DIR"/.[!.]* "$BACKUP_DIR"/..?*; do
        [ -e "$bitem" ] || [ -L "$bitem" ] || continue
        bname=$(basename "$bitem")
        case "$bname" in
          .env|data|.runtime|build|node_modules) continue ;;
        esac
        rm -rf "$ROOT/$bname"
        cp -Rp "$bitem" "$ROOT/$bname" || true
      done
    fi
    if [ "$HAD_VERSION" = "1" ]; then
      printf '%s\n' "$CURRENT" > "$ROOT/VERSION"
    else
      rm -f "$ROOT/VERSION"
    fi
    log "update rolled back files and version marker to $CURRENT"
  fi

  if [ -n "$TMP" ]; then rm -rf "$TMP"; fi
  rm -rf "$LOCK_DIR"
  exit "$STATUS"
}
trap cleanup EXIT HUP INT TERM

rotate_log_if_needed() {
  if [ -f "$LOG_FILE" ]; then
    LOG_SIZE=$(stat -f %z "$LOG_FILE" 2>/dev/null || wc -c < "$LOG_FILE" 2>/dev/null || echo 0)
    if [ "${LOG_SIZE:-0}" -ge 2097152 ]; then
      mv -f "$LOG_FILE" "${LOG_FILE}.1" 2>/dev/null || true
    fi
  fi
}

rotate_service_logs() {
  for SVC_LOG in "$LOG_DIR"/launchd-*.log "$LOG_DIR/cloudflared.err.log" "$LOG_DIR/cloudflared.log"; do
    [ -f "$SVC_LOG" ] && [ ! -L "$SVC_LOG" ] || continue
    SVC_SIZE=$(stat -f %z "$SVC_LOG" 2>/dev/null || wc -c < "$SVC_LOG" 2>/dev/null || echo 0)
    if [ "${SVC_SIZE:-0}" -ge 5242880 ]; then
      cp -f "$SVC_LOG" "${SVC_LOG}.1" 2>/dev/null || true
      : > "$SVC_LOG" 2>/dev/null || true
    fi
  done
}
rotate_service_logs

log() {
  rotate_log_if_needed
  TS=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
  printf '[%s] %s\n' "$TS" "$1" >> "$LOG_FILE"
  case "$1" in
    WARN*|ERROR*)
      printf '[%s] [updater] %s\n' "$TS" "$1" >> "$LOG_DIR/incidents.log"
      ;;
  esac
}

sync_distribution_best_effort() {
  SCRIPT="$ROOT/scripts/macos/sync-distribution.sh"
  [ -f "$SCRIPT" ] || return 0

  SYNC_ERR=$(/bin/sh "$SCRIPT" "$ROOT" "$PUBLIC_BASE" 2>&1 >/dev/null || printf '__SYNC_FAILED__')
  case "$SYNC_ERR" in
    *__SYNC_FAILED__)
      log "WARN distribution sync failed"
      ;;
  esac
}

version_gt() {
  A=$1
  B=$2
  OLD_IFS=$IFS
  IFS=.
  set -- $A
  A1=${1:-0}; A2=${2:-0}; A3=${3:-0}
  set -- $B
  B1=${1:-0}; B2=${2:-0}; B3=${3:-0}
  IFS=$OLD_IFS

  [ "$A1" -gt "$B1" ] && return 0
  [ "$A1" -lt "$B1" ] && return 1
  [ "$A2" -gt "$B2" ] && return 0
  [ "$A2" -lt "$B2" ] && return 1
  [ "$A3" -gt "$B3" ] && return 0
  return 1
}

if [ -f "$ROOT/VERSION" ]; then
  HAD_VERSION=1
  CURRENT=$(tr -d ' \r\n\t' < "$ROOT/VERSION")
fi

TMP=$(mktemp -d "$ROOT/data/update.XXXXXX")

MANIFEST="$TMP/manifest.json"
/usr/bin/curl -fsS --proto '=https' --tlsv1.2 --retry 3 --connect-timeout 10 --max-time 30   -H 'Cache-Control: no-cache'   "$MANIFEST_URL?t=$(date +%s)"   -o "$MANIFEST"

NODE_BIN=$(command -v node 2>/dev/null || true)
if [ -z "$NODE_BIN" ] && [ -x "$ROOT/.runtime/node/bin/node" ]; then NODE_BIN="$ROOT/.runtime/node/bin/node"; fi
if [ -z "$NODE_BIN" ] && [ -x /opt/homebrew/bin/node ]; then NODE_BIN=/opt/homebrew/bin/node; fi
if [ -z "$NODE_BIN" ] && [ -x /usr/local/bin/node ]; then NODE_BIN=/usr/local/bin/node; fi
SIGNING_SCRIPT="$ROOT/scripts/release/release-signing.mjs"
SIGNING_PUB="$ROOT/scripts/release/release-public.pem"
if [ -z "$NODE_BIN" ] || [ ! -f "$SIGNING_SCRIPT" ] || [ ! -f "$SIGNING_PUB" ]; then
  log "ERROR refusing unverified manifest: Ed25519 verifier, public key, or node runtime is missing"
  exit 2
fi
if ! "$NODE_BIN" "$SIGNING_SCRIPT" verify --manifest "$MANIFEST" --public "$SIGNING_PUB" >/dev/null 2>&1; then
  log "ERROR manifest Ed25519 signature verification failed"
  exit 2
fi

read_json() {
  KEY=$1
  /usr/bin/plutil -extract "$KEY" raw -o - "$MANIFEST" 2>/dev/null || true
}

LATEST=$(read_json version)
URL=$(read_json url)
EXPECTED=$(read_json sha256 | tr '[:upper:]' '[:lower:]' | tr -d ' \r\n\t')

if [ -z "$LATEST" ] || [ -z "$URL" ] || [ -z "$EXPECTED" ]; then
  log "ERROR invalid update manifest"
  exit 2
fi

if ! printf '%s\n' "$LATEST" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then
  log "ERROR invalid manifest version: $LATEST"
  exit 2
fi

case "$URL" in
  https://*) ;;
  *)
    log "ERROR invalid manifest release url (must use https://): $URL"
    exit 2
    ;;
esac
case "$URL" in
  "${PUBLIC_BASE}/releases/${LATEST}/"*) ;;
  *)
    log "ERROR invalid manifest release url (origin mismatch or invalid path): $URL"
    exit 2
    ;;
esac

if ! printf '%s\n' "$EXPECTED" | grep -Eq '^[0-9a-f]{64}$'; then
  log "ERROR invalid manifest sha256"
  exit 2
fi

sync_distribution_best_effort

if [ "$FORCE" -ne 1 ] && ! version_gt "$LATEST" "$CURRENT"; then
  exit 0
fi

wait_for_active_jobs_drain() {
  [ "$FORCE" -eq 1 ] && return 0
  HEALTH_PORT=3232
  if [ -f "$ROOT/.env" ]; then
    ENV_PORT=$(sed -n 's/^[[:space:]]*NOMSOD_AGENT_GUARDIAN_HEALTH_PORT[[:space:]]*=[[:space:]]*"\{0,1\}\([0-9][0-9]*\)"\{0,1\}[[:space:]]*$/\1/p' "$ROOT/.env" | tail -n 1 || true)
    if [ -n "$ENV_PORT" ]; then
      HEALTH_PORT=$ENV_PORT
    fi
  fi
  DRAIN_START=$(date +%s)
  DRAIN_MAX=60
  LOGGED_WAIT=0
  while :; do
    HEALTH_JSON=$(/usr/bin/curl -fsS --connect-timeout 1 --max-time 2 "http://127.0.0.1:${HEALTH_PORT}/health" 2>/dev/null || true)
    [ -n "$HEALTH_JSON" ] || return 0
    ACTIVE_JOBS=$(printf '%s' "$HEALTH_JSON" | /usr/bin/plutil -extract activeJobs raw -o - - 2>/dev/null || echo 0)
    case "$ACTIVE_JOBS" in
      ''|*[!0-9]*) ACTIVE_JOBS=0 ;;
    esac
    if [ "$ACTIVE_JOBS" -le 0 ]; then
      if [ "$LOGGED_WAIT" -eq 1 ]; then
        log "active async jobs drained; proceeding with update"
      fi
      return 0
    fi
    if [ "$LOGGED_WAIT" -eq 0 ]; then
      log "waiting up to ${DRAIN_MAX}s for ${ACTIVE_JOBS} active async job(s) to drain before update"
      LOGGED_WAIT=1
    fi
    NOW_TS=$(date +%s)
    if [ $((NOW_TS - DRAIN_START)) -ge "$DRAIN_MAX" ]; then
      log "active async job drain timed out after ${DRAIN_MAX}s; proceeding with update"
      return 0
    fi
    sleep 2
  done
}

wait_for_active_jobs_drain

log "updating $CURRENT -> $LATEST"

ARCHIVE="$TMP/release.tar.gz"
/usr/bin/curl -fsS --proto '=https' --tlsv1.2 --retry 3 --connect-timeout 15 --max-time 300 "$URL" -o "$ARCHIVE"
ACTUAL=$(/usr/bin/shasum -a 256 "$ARCHIVE" | awk '{print $1}')
if [ "$ACTUAL" != "$EXPECTED" ]; then
  log "ERROR checksum mismatch expected=$EXPECTED actual=$ACTUAL"
  exit 3
fi

STAGE="$TMP/stage"
mkdir -p "$STAGE"
/usr/bin/tar -xzf "$ARCHIVE" -C "$STAGE"

RELEASE_ROOT="$STAGE"
if [ ! -f "$RELEASE_ROOT/VERSION" ]; then
  FIRST=$(find "$STAGE" -mindepth 1 -maxdepth 1 -type d | head -1)
  if [ -n "$FIRST" ] && [ -f "$FIRST/VERSION" ]; then
    RELEASE_ROOT="$FIRST"
  else
    log "ERROR release package missing VERSION"
    exit 4
  fi
fi

BACKUP_DIR="$TMP/backup"
mkdir -p "$BACKUP_DIR"
for item in "$RELEASE_ROOT"/* "$RELEASE_ROOT"/.[!.]* "$RELEASE_ROOT"/..?*; do
  [ -e "$item" ] || continue
  name=$(basename "$item")
  case "$name" in
    .env|data|.runtime|build|node_modules) continue ;;
  esac
  if [ -e "$ROOT/$name" ] || [ -L "$ROOT/$name" ]; then
    cp -Rp "$ROOT/$name" "$BACKUP_DIR/$name"
  fi
done

UPDATE_STARTED=1

for item in "$RELEASE_ROOT"/* "$RELEASE_ROOT"/.[!.]* "$RELEASE_ROOT"/..?*; do
  [ -e "$item" ] || continue
  name=$(basename "$item")
  case "$name" in
    .env|data|.runtime|build|node_modules) continue ;;
  esac
  rm -rf "$ROOT/$name"
  cp -R "$item" "$ROOT/$name"
done

# Archives published from Windows do not preserve Unix executable bits.
chmod +x "$ROOT/scripts/macos/"*.sh
chmod 700 "$ROOT/scripts/macos/Nomsod MCP "* 2>/dev/null || true

ROLE=agent
if [ -f "$ROOT/data/install-role.txt" ]; then
  ROLE=$(tr '[:upper:]' '[:lower:]' < "$ROOT/data/install-role.txt" | tr -d ' \r\n\t')
fi
case "$ROLE" in
  both|supervisor|agent) ;;
  *) ROLE=agent ;;
esac

GW_HOST=127.0.0.1
GW_PORT=3219
if [ -f "$ROOT/.env" ]; then
  ENV_GW_HOST=$(sed -n 's/^[[:space:]]*NOMSOD_GATEWAY_HOST[[:space:]]*=[[:space:]]*"\{0,1\}\([^"[:space:]#]*\)"\{0,1\}[[:space:]]*$/\1/p' "$ROOT/.env" | tail -n 1 || true)
  case "$ENV_GW_HOST" in
    ''|0.0.0.0|::|'[::]') ;;
    *) GW_HOST=$ENV_GW_HOST ;;
  esac
  ENV_GW_PORT=$(sed -n 's/^[[:space:]]*NOMSOD_GATEWAY_PORT[[:space:]]*=[[:space:]]*"\{0,1\}\([0-9][0-9]*\)"\{0,1\}[[:space:]]*$/\1/p' "$ROOT/.env" | tail -n 1 || true)
  if [ -n "$ENV_GW_PORT" ]; then
    GW_PORT=$ENV_GW_PORT
  fi
fi

drain_tunnel_for_supervisor_restart() {
  case "$ROLE" in
    both|supervisor) ;;
    *) return 0 ;;
  esac
  TUNNEL_DOMAIN="gui/$(id -u)"
  TUNNEL_LABEL="com.nomsod.mcp.cloudflared"
  TUNNEL_PLIST="$HOME/Library/LaunchAgents/${TUNNEL_LABEL}.plist"
  [ -f "$TUNNEL_PLIST" ] || return 0
  /bin/launchctl print "${TUNNEL_DOMAIN}/${TUNNEL_LABEL}" 2>/dev/null | grep -q 'state = running' || return 0

  HEALTH_JSON=$(/usr/bin/curl -fsS --connect-timeout 1 --max-time 2 "http://${GW_HOST}:${GW_PORT}/health" 2>/dev/null || true)
  [ -n "$HEALTH_JSON" ] || return 0
  READY_PEERS=$(printf '%s' "$HEALTH_JSON" | /usr/bin/plutil -extract cluster.readyTunnelPeers raw -o - - 2>/dev/null || echo 0)
  case "$READY_PEERS" in
    ''|*[!0-9]*) READY_PEERS=0 ;;
  esac
  [ "$READY_PEERS" -ge 1 ] || return 0

  log "draining local cloudflared before Supervisor restart (readyTunnelPeers=${READY_PEERS})"
  /bin/launchctl bootout "${TUNNEL_DOMAIN}/${TUNNEL_LABEL}" >/dev/null 2>&1 || true
  TUNNEL_DRAINED=1
  sleep 2

  DRAIN_DEADLINE=$(( $(date +%s) + 15 ))
  while [ "$(date +%s)" -lt "$DRAIN_DEADLINE" ]; do
    H_JSON=$(/usr/bin/curl -fsS --connect-timeout 1 --max-time 2 "http://${GW_HOST}:${GW_PORT}/health" 2>/dev/null || true)
    [ -n "$H_JSON" ] || break
    IN_FLIGHT=$(printf '%s' "$H_JSON" | /usr/bin/plutil -extract runtime.inFlight raw -o - - 2>/dev/null || echo 0)
    case "$IN_FLIGHT" in
      ''|*[!0-9]*) IN_FLIGHT=0 ;;
    esac
    [ "$IN_FLIGHT" -le 0 ] && break
    sleep 1
  done
}

wait_for_supervisor_health() {
  HEALTH_DEADLINE=$(( $(date +%s) + 40 ))
  while [ "$(date +%s)" -lt "$HEALTH_DEADLINE" ]; do
    if /usr/bin/curl -fsS --connect-timeout 1 --max-time 2 "http://${GW_HOST}:${GW_PORT}/health" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

wait_for_tunnel_ready() {
  TUNNEL_DEADLINE=$(( $(date +%s) + 20 ))
  while [ "$(date +%s)" -lt "$TUNNEL_DEADLINE" ]; do
    H_JSON=$(/usr/bin/curl -fsS --connect-timeout 1 --max-time 2 "http://${GW_HOST}:${GW_PORT}/health" 2>/dev/null || true)
    if [ -n "$H_JSON" ]; then
      T_READY=$(printf '%s' "$H_JSON" | /usr/bin/plutil -extract tunnelReady raw -o - - 2>/dev/null || echo false)
      if [ "$T_READY" = "true" ] || [ "$T_READY" = "1" ]; then
        return 0
      fi
    fi
    sleep 1
  done
  return 1
}

has_cluster_peers() {
  H_JSON=$(/usr/bin/curl -fsS --connect-timeout 1 --max-time 2 "http://${GW_HOST}:${GW_PORT}/health" 2>/dev/null || true)
  if [ -n "$H_JSON" ]; then
    R_PEERS=$(printf '%s' "$H_JSON" | /usr/bin/plutil -extract cluster.readyTunnelPeers raw -o - - 2>/dev/null || echo 0)
    E_PEERS=$(printf '%s' "$H_JSON" | /usr/bin/plutil -extract cluster.expectedPeers raw -o - - 2>/dev/null || echo 0)
    case "$R_PEERS" in ''|*[!0-9]*) R_PEERS=0 ;; esac
    case "$E_PEERS" in ''|*[!0-9]*) E_PEERS=0 ;; esac
    if [ "$R_PEERS" -gt 0 ] || [ "$E_PEERS" -gt 0 ]; then
      return 0
    fi
  fi
  if [ -f "$ROOT/.env" ]; then
    ENV_PEERS=$(sed -n 's/^[[:space:]]*\(NOMSOD_PEER_URLS\|NOMSOD_CLUSTER_PEERS\|NOMSOD_PEERS\)[[:space:]]*=[[:space:]]*//p' "$ROOT/.env" | tr -d ' \r\n\t"'"'"'' || true)
    if [ -n "$ENV_PEERS" ]; then
      return 0
    fi
  fi
  return 1
}

fallback_stagger_seconds() {
  ASSUME_PEERS=${1:-0}
  ENV_STAGGER=""
  ENV_NODE=""
  if [ -f "$ROOT/.env" ]; then
    ENV_STAGGER=$(sed -n 's/^[[:space:]]*NOMSOD_UPDATE_STAGGER_SECONDS[[:space:]]*=[[:space:]]*"\{0,1\}\([0-9][0-9]*\)"\{0,1\}[[:space:]]*$/\1/p' "$ROOT/.env" | tail -n 1 || true)
    ENV_NODE=$(sed -n 's/^[[:space:]]*NOMSOD_NODE_NAME[[:space:]]*=[[:space:]]*//p' "$ROOT/.env" | tail -n 1 | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/" || true)
  fi
  if [ -n "$ENV_STAGGER" ]; then
    printf '%s' "$ENV_STAGGER"
    return 0
  fi
  if [ "$ASSUME_PEERS" != "1" ] && ! has_cluster_peers; then
    printf '0'
    return 0
  fi
  NODE_LC=$(printf '%s' "${ENV_NODE:-$(hostname -s 2>/dev/null || echo mac)}" | tr '[:upper:]' '[:lower:]')
  case "$NODE_LC" in
    [a-m]*) printf '30' ;;
    *) printf '0' ;;
  esac
}

acquire_hub_update_lease() {
  [ "$FORCE" -eq 1 ] && return 0
  case "$ROLE" in
    both|supervisor) ;;
    *) return 0 ;;
  esac
  UTILS_SCRIPT="$ROOT/scripts/release/release-utils.mjs"
  LEASE_BODY_B64=$("$NODE_BIN" -e 'process.stdout.write(Buffer.from(JSON.stringify({targetVersion:process.argv[1],ttlMs:180000})).toString("base64"));' "$LATEST" 2>/dev/null || true)
  LEASE_DEADLINE=$(( $(date +%s) + 195 ))
  LOGGED_LEASE_WAIT=0
  while [ "$(date +%s)" -lt "$LEASE_DEADLINE" ]; do
    RESP=""
    if [ -n "${NODE_BIN:-}" ] && [ -x "$NODE_BIN" ] && [ -f "$UTILS_SCRIPT" ] && [ -n "$LEASE_BODY_B64" ]; then
      RESP=$("$NODE_BIN" "$UTILS_SCRIPT" control-call --runtime-root "$ROOT" --method POST --path /cluster/update-lease/acquire --body-base64 "$LEASE_BODY_B64" --timeout 4000 2>/dev/null || true)
    fi
    PARSED_LINE=$(printf '%s' "$RESP" | "$NODE_BIN" -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{try{const j=JSON.parse(d);const st=Number(j.status||0);const gr=j.json&&j.json.granted===true?"1":(j.json&&j.json.granted===false?"0":"x");const leg=Number(j.json&&j.json.legacyPeers||0);const h=String((j.json&&j.json.holder&&j.json.holder.nodeName)||"peer").replace(/[\r\n|]+/g," ");console.log(`${st}|${gr}|${leg}|${h}`);}catch{console.log("0|x|0|peer");}});' 2>/dev/null || echo "0|x|0|peer")
    IFS='|' read -r STATUS_CODE GRANTED LEGACY_PEERS HOLDER <<EOF
$PARSED_LINE
EOF
    STATUS_CODE=${STATUS_CODE:-0}
    GRANTED=${GRANTED:-x}
    LEGACY_PEERS=${LEGACY_PEERS:-0}
    HOLDER=${HOLDER:-peer}
    if [ "$STATUS_CODE" = "0" ] || [ "$STATUS_CODE" = "404" ]; then
      STAGGER=$(fallback_stagger_seconds 0)
      if [ "${STAGGER:-0}" -gt 0 ]; then
        log "rolling update lease endpoint unavailable; waiting fallback stagger ${STAGGER}s before Supervisor restart"
        sleep "$STAGGER"
      fi
      return 0
    fi
    if [ "$STATUS_CODE" = "200" ] && [ "$GRANTED" = "1" ]; then
      HUB_LEASE_HELD=1
      if [ "${LEGACY_PEERS:-0}" -gt 0 ]; then
        STAGGER=$(fallback_stagger_seconds 1)
        if [ "${STAGGER:-0}" -gt 0 ]; then
          log "acquired update lease with ${LEGACY_PEERS} legacy peer(s); applying ${STAGGER}s stagger before restart"
          sleep "$STAGGER"
        fi
      elif [ "$LOGGED_LEASE_WAIT" -eq 1 ]; then
        log "acquired cluster rolling-update lease; proceeding with Supervisor restart"
      fi
      return 0
    fi
    if [ "$STATUS_CODE" = "409" ] && [ "$GRANTED" = "0" ]; then
      if [ "$LOGGED_LEASE_WAIT" -eq 0 ]; then
        log "waiting up to 195s for cluster update lease held by ${HOLDER}"
        LOGGED_LEASE_WAIT=1
      fi
      sleep 5
      continue
    fi
    log "WARN cluster update lease endpoint returned HTTP ${STATUS_CODE}; stopping lease wait"
    STAGGER=$(fallback_stagger_seconds 0)
    if [ "${STAGGER:-0}" -gt 0 ]; then
      sleep "$STAGGER"
    fi
    return 0
  done
  log "WARN timed out waiting 195s for cluster update lease; proceeding with Supervisor restart"
  return 0
}

stop_lingering_mac_script() {
  TARGET_SCRIPT=$1
  [ -n "$TARGET_SCRIPT" ] || return 0
  PIDS=$(/bin/ps -eo pid=,args= 2>/dev/null | /usr/bin/grep -F -- "$TARGET_SCRIPT" | /usr/bin/awk -v self="$$" '$1 != self && $2 !~ /grep$/ { print $1 }' || true)
  [ -n "$PIDS" ] || return 0
  for PID in $PIDS; do
    kill -TERM "$PID" 2>/dev/null || true
  done
  WAIT=0
  while [ "$WAIT" -lt 20 ]; do
    ALIVE=""
    for PID in $PIDS; do
      if kill -0 "$PID" 2>/dev/null; then ALIVE="$ALIVE $PID"; fi
    done
    [ -z "$ALIVE" ] && return 0
    WAIT=$((WAIT + 1))
    sleep 0.25
  done
  for PID in $ALIVE; do
    kill -KILL "$PID" 2>/dev/null || true
  done
  sleep 0.5
}

restart_user_launch_agent() {
  LABEL=$1
  SCRIPT_MATCH=${2:-}
  DOMAIN="gui/$(id -u)"
  PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"
  [ -f "$PLIST" ] || return 0
  if /bin/launchctl print "${DOMAIN}/${LABEL}" >/dev/null 2>&1; then
    /bin/launchctl bootout "${DOMAIN}/${LABEL}" >/dev/null 2>&1 || true
    WAIT=0
    while /bin/launchctl print "${DOMAIN}/${LABEL}" >/dev/null 2>&1 && [ "$WAIT" -lt 20 ]; do
      WAIT=$((WAIT + 1))
      sleep 0.25
    done
  fi
  if [ -n "$SCRIPT_MATCH" ]; then
    stop_lingering_mac_script "$SCRIPT_MATCH"
  fi
  ATTEMPT=1
  while [ "$ATTEMPT" -le 3 ]; do
    if /bin/launchctl bootstrap "$DOMAIN" "$PLIST" >/dev/null 2>&1; then
      /bin/launchctl kickstart -k "${DOMAIN}/${LABEL}" >/dev/null 2>&1 || true
      return 0
    fi
    ATTEMPT=$((ATTEMPT + 1))
    sleep 1
  done
  log "ERROR failed to restart ${LABEL}"
  return 1
}

TUNNEL_PLIST_PATH="$HOME/Library/LaunchAgents/com.nomsod.mcp.cloudflared.plist"
TUNNEL_PLIST_SHA_BEFORE=""
if [ -f "$TUNNEL_PLIST_PATH" ]; then
  TUNNEL_PLIST_SHA_BEFORE=$(/usr/bin/shasum -a 256 "$TUNNEL_PLIST_PATH" 2>/dev/null | awk '{print $1}' || true)
fi

# Build dependencies, dist, control app, and plists BEFORE draining cloudflared
# so this Hub continues serving traffic throughout the entire build phase.
set -- "$ROLE" --no-start
if [ "$SKIP_CUA_DRIVER" -eq 1 ]; then
  set -- "$@" --skip-cua-driver
fi
if [ "$SKIP_SSH_MESH" -eq 1 ]; then
  set -- "$@" --skip-ssh-mesh
fi
NOMSOD_UPDATE_IN_PROGRESS=1 /bin/sh "$ROOT/scripts/macos/install.sh" "$@"

TUNNEL_PLIST_CHANGED=0
if [ -f "$TUNNEL_PLIST_PATH" ]; then
  TUNNEL_PLIST_SHA_AFTER=$(/usr/bin/shasum -a 256 "$TUNNEL_PLIST_PATH" 2>/dev/null | awk '{print $1}' || true)
  if [ "$TUNNEL_PLIST_SHA_AFTER" != "$TUNNEL_PLIST_SHA_BEFORE" ]; then
    TUNNEL_PLIST_CHANGED=1
  fi
fi

case "$ROLE" in
  both|supervisor)
    USE_SYSTEM_SUPERVISOR=0
    SYS_SUP_PLIST="/Library/LaunchDaemons/com.nomsod.mcp.supervisor.plist"
    if /bin/launchctl print "system/com.nomsod.mcp.supervisor" >/dev/null 2>&1; then
      USE_SYSTEM_SUPERVISOR=1
      SYS_PIDS=$(/bin/ps -eo pid=,uid=,args= 2>/dev/null | /usr/bin/grep -F -- "$ROOT/dist/bootstrap/supervisor.js" | /usr/bin/awk -v self="$$" '$1 != self && $3 !~ /grep$/ { print $1 ":" $2 }' || true)
      CUR_UID=$(id -u)
      for ENTRY in $SYS_PIDS; do
        P_UID=${ENTRY#*:}
        if [ "$CUR_UID" -ne 0 ] && [ "$P_UID" != "$CUR_UID" ]; then
          log "ERROR cannot recycle system LaunchDaemon com.nomsod.mcp.supervisor owned by uid=${P_UID} from uid=${CUR_UID}"
          exit 6
        fi
      done
    elif [ -f "$SYS_SUP_PLIST" ]; then
      log "ERROR $SYS_SUP_PLIST exists on disk but com.nomsod.mcp.supervisor is not loaded in the system domain; refusing to silently skip restart"
      exit 6
    fi
    acquire_hub_update_lease
    drain_tunnel_for_supervisor_restart
    rm -f "$ROOT/data/runtime-state.json"
    if [ "$USE_SYSTEM_SUPERVISOR" -eq 1 ]; then
      stop_lingering_mac_script "$ROOT/dist/bootstrap/supervisor.js"
    else
      restart_user_launch_agent com.nomsod.mcp.supervisor "$ROOT/dist/bootstrap/supervisor.js"
    fi
    if ! wait_for_supervisor_health; then
      log "WARN Supervisor /health did not respond within 40s after restart"
    fi
    ensure_tunnel_running "$TUNNEL_PLIST_CHANGED"
    if [ "${TUNNEL_RESTORED:-0}" = "1" ] && [ "$HUB_LEASE_HELD" = "1" ]; then
      if ! wait_for_tunnel_ready; then
        log "WARN local tunnel did not report tunnelReady=true within 20s after restart"
      fi
    fi
    release_hub_update_lease 5
    ;;
esac

case "$ROLE" in
  both|agent)
    rm -f "$ROOT/data/agent-runtime-state.json"
    restart_user_launch_agent com.nomsod.mcp.agent "$ROOT/dist/bootstrap/agent.js"
    ;;
esac

restart_user_launch_agent com.nomsod.mcp.control "" || log "WARN failed to restart com.nomsod.mcp.control (continuing)"

INSTALLED=$(tr -d ' \r\n\t' < "$ROOT/VERSION")
if [ "$INSTALLED" != "$LATEST" ]; then
  log "ERROR installed version mismatch expected=$LATEST actual=$INSTALLED"
  exit 5
fi

sync_dev_repo_best_effort() {
  [ -f "$ROOT/.env" ] || return 0
  REPO_DIR=$(sed -n 's/^[[:space:]]*NOMSOD_DEV_REPO_DIR[[:space:]]*=[[:space:]]*//p' "$ROOT/.env" | tail -n 1 | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/")
  [ -n "$REPO_DIR" ] && [ -d "$REPO_DIR/.git" ] || return 0
  command -v git >/dev/null 2>&1 || return 0

  CUR_BRANCH=$(git -C "$REPO_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null || true)
  if [ "$CUR_BRANCH" != "main" ]; then
    log "skipping dev repo sync ($REPO_DIR): branch=$CUR_BRANCH"
    return 0
  fi
  if [ -n "$(git -C "$REPO_DIR" status --porcelain 2>/dev/null || true)" ]; then
    log "skipping dev repo sync ($REPO_DIR): working tree dirty"
    return 0
  fi
  BEFORE_SHA=$(git -C "$REPO_DIR" rev-parse --short HEAD 2>/dev/null || true)
  if ! git -C "$REPO_DIR" fetch --prune origin >/dev/null 2>&1; then
    log "WARN dev repo fetch failed ($REPO_DIR)"
    return 0
  fi
  if ! git -C "$REPO_DIR" pull --ff-only origin main >/dev/null 2>&1; then
    log "skipping dev repo sync ($REPO_DIR): cannot fast-forward"
    return 0
  fi
  AFTER_SHA=$(git -C "$REPO_DIR" rev-parse --short HEAD 2>/dev/null || true)
  if [ -n "$AFTER_SHA" ] && [ "$AFTER_SHA" != "$BEFORE_SHA" ]; then
    log "dev repo synced ($REPO_DIR): $BEFORE_SHA -> $AFTER_SHA"
  fi
}

UPDATE_COMMITTED=1
sync_dev_repo_best_effort
log "update complete version=$LATEST"

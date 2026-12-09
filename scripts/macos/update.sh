#!/bin/sh
set -eu

ROOT=
MANIFEST_URL=
SKIP_CUA_DRIVER=0
SKIP_SSH_MESH=0

while [ "$#" -gt 0 ]; do
  case "$1" in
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

PUBLIC_BASE=${MANIFEST_URL%/releases/latest/macos.json}
if [ -z "$PUBLIC_BASE" ] || [ "$PUBLIC_BASE" = "$MANIFEST_URL" ]; then
  PUBLIC_BASE=https://mcp.nomsod.net
fi

LOCK_DIR="$ROOT/data/update.lock"
LOG_DIR="$ROOT/data/logs"
LOG_FILE="$LOG_DIR/updater.log"
TMP=
UPDATE_STARTED=0
UPDATE_COMMITTED=0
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

cleanup() {
  STATUS=$?
  trap - EXIT HUP INT TERM

  if [ "$UPDATE_STARTED" = "1" ] && [ "$UPDATE_COMMITTED" != "1" ]; then
    if [ "$HAD_VERSION" = "1" ]; then
      printf '%s\n' "$CURRENT" > "$ROOT/VERSION"
    else
      rm -f "$ROOT/VERSION"
    fi
    log "update rolled back version marker to $CURRENT"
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
/usr/bin/curl -fsSL --retry 3 --connect-timeout 10 --max-time 30   -H 'Cache-Control: no-cache'   "$MANIFEST_URL?t=$(date +%s)"   -o "$MANIFEST"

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
  https://*/releases/"$LATEST"/*) ;;
  *)
    log "ERROR invalid manifest release url: $URL"
    exit 2
    ;;
esac

if ! printf '%s\n' "$EXPECTED" | grep -Eq '^[0-9a-f]{64}$'; then
  log "ERROR invalid manifest sha256"
  exit 2
fi

sync_distribution_best_effort

if ! version_gt "$LATEST" "$CURRENT"; then
  exit 0
fi

log "updating $CURRENT -> $LATEST"

ARCHIVE="$TMP/release.tar.gz"
/usr/bin/curl -fsSL --retry 3 --connect-timeout 15 --max-time 300 "$URL" -o "$ARCHIVE"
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

set -- "$ROLE"
if [ "$SKIP_CUA_DRIVER" -eq 1 ]; then
  set -- "$@" --skip-cua-driver
fi
if [ "$SKIP_SSH_MESH" -eq 1 ]; then
  set -- "$@" --skip-ssh-mesh
fi
NOMSOD_UPDATE_IN_PROGRESS=1 /bin/sh "$ROOT/scripts/macos/install.sh" "$@"

INSTALLED=$(tr -d ' \r\n\t' < "$ROOT/VERSION")
if [ "$INSTALLED" != "$LATEST" ]; then
  log "ERROR installed version mismatch expected=$LATEST actual=$INSTALLED"
  exit 5
fi

UPDATE_COMMITTED=1
log "update complete version=$LATEST"

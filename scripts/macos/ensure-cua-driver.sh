#!/bin/sh
set -eu

INSTALLER_URL="${NOMSOD_CUA_INSTALLER_URL:-https://cua.ai/driver/install.sh}"
FORCE=0
QUIET=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --force) FORCE=1 ;;
    --quiet) QUIET=1 ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
  shift
done

info() {
  if [ "$QUIET" -ne 1 ]; then
    printf '[cua-driver] %s\n' "$1"
  fi
}

SKIP_VAL=$(printf '%s' "${NOMSOD_SKIP_CUA_INSTALL:-}" | tr '[:upper:]' '[:lower:]' | tr -d ' \r\n\t')
if [ "$FORCE" -ne 1 ]; then
  case "$SKIP_VAL" in
    1|true|yes|on)
      info "Skipped because NOMSOD_SKIP_CUA_INSTALL=${NOMSOD_SKIP_CUA_INSTALL:-}."
      exit 0
      ;;
  esac
fi

find_cua_driver() {
  if [ -n "${NOMSOD_CUA_BIN:-}" ] && [ -x "$NOMSOD_CUA_BIN" ]; then
    printf '%s' "$NOMSOD_CUA_BIN"
    return 0
  fi

  if command -v cua-driver >/dev/null 2>&1; then
    command -v cua-driver
    return 0
  fi

  for candidate in \
    "$HOME/.local/bin/cua-driver" \
    /opt/homebrew/bin/cua-driver \
    /usr/local/bin/cua-driver \
    "/Applications/CuaDriver.app/Contents/MacOS/cua-driver" \
    "$HOME/Applications/CuaDriver.app/Contents/MacOS/cua-driver" \
    "/Applications/Cua Spaces.app/Contents/Resources/cua-driver" \
    "$HOME/.cargo/bin/cua-driver"
  do
    if [ -x "$candidate" ]; then
      printf '%s' "$candidate"
      return 0
    fi
  done

  return 1
}

if [ "$FORCE" -ne 1 ]; then
  EXISTING=$(find_cua_driver 2>/dev/null || true)
  if [ -n "$EXISTING" ]; then
    info "Already installed: $EXISTING"
    exit 0
  fi
fi

TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/nomsod-cua.XXXXXX")
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT HUP INT TERM

INSTALLER_FILE="$TMP_DIR/install-cua-driver.sh"
info "Downloading official Cua Driver installer from $INSTALLER_URL..."
/usr/bin/curl -fsSL --retry 2 --connect-timeout 15 --max-time 60 "$INSTALLER_URL" -o "$INSTALLER_FILE"

if [ ! -s "$INSTALLER_FILE" ]; then
  echo "[cua-driver] Downloaded installer is empty." >&2
  exit 1
fi

info "Running Cua Driver installer..."
/bin/bash "$INSTALLER_FILE"

INSTALLED=$(find_cua_driver 2>/dev/null || true)
if [ -n "$INSTALLED" ]; then
  "$INSTALLED" telemetry disable >/dev/null 2>&1 || true
  info "Installed successfully (telemetry disabled): $INSTALLED"
  info "Note: On macOS, grant Accessibility & Screen Recording once via: cua-driver permissions grant"
  exit 0
fi

echo "[cua-driver] Installer finished, but cua-driver binary was not found in standard paths." >&2
exit 1

#!/bin/sh
set -eu

ROOT=${1:-}
PUBLIC_BASE=${2:-${NOMSOD_PUBLIC_BASE_URL:-https://mcp.nomsod.net}}

if [ -z "$ROOT" ]; then
  ROOT=$(cd "$(dirname "$0")/../.." && pwd)
fi
PUBLIC_BASE=${PUBLIC_BASE%/}
case "$PUBLIC_BASE" in
  https://*) ;;
  *) echo "Invalid public base URL (must be https): $PUBLIC_BASE" >&2; exit 2 ;;
esac

NODE_BIN=$(command -v node 2>/dev/null || true)
if [ -z "$NODE_BIN" ] && [ -x "$ROOT/.runtime/node/bin/node" ]; then NODE_BIN="$ROOT/.runtime/node/bin/node"; fi
if [ -z "$NODE_BIN" ] && [ -x /opt/homebrew/bin/node ]; then NODE_BIN=/opt/homebrew/bin/node; fi
if [ -z "$NODE_BIN" ] && [ -x /usr/local/bin/node ]; then NODE_BIN=/usr/local/bin/node; fi
SIGNING_SCRIPT="$ROOT/scripts/release/release-signing.mjs"
SIGNING_PUB="$ROOT/scripts/release/release-public.pem"
if [ -z "$NODE_BIN" ] || [ ! -f "$SIGNING_SCRIPT" ] || [ ! -f "$SIGNING_PUB" ]; then
  echo "Refusing unverified distribution sync: Ed25519 verifier, public key, or node runtime is missing." >&2
  exit 2
fi

DIST="$ROOT/data/distribution"
mkdir -p "$ROOT/data"
TMP=$(mktemp -d "$ROOT/data/distribution-sync.XXXXXX")
trap 'rm -rf "$TMP"' EXIT HUP INT TERM

read_json() {
  FILE=$1
  KEY=$2
  /usr/bin/plutil -extract "$KEY" raw -o - "$FILE" 2>/dev/null || true
}

sync_platform() {
  PLATFORM=$1
  INSTALLER=$2
  STAMP=$(date +%s)
  MANIFEST_TMP="$TMP/$PLATFORM.json"

  /usr/bin/curl -fsS --proto '=https' --tlsv1.2 --retry 3 --connect-timeout 10 --max-time 30 \
    -H 'Cache-Control: no-cache' \
    "$PUBLIC_BASE/releases/latest/$PLATFORM.json?t=$STAMP" \
    -o "$MANIFEST_TMP"

  if ! "$NODE_BIN" "$SIGNING_SCRIPT" verify --manifest "$MANIFEST_TMP" --public "$SIGNING_PUB" >/dev/null 2>&1; then
    echo "Invalid $PLATFORM distribution manifest signature." >&2
    return 2
  fi

  VERSION=$(read_json "$MANIFEST_TMP" version)
  ARTIFACT_URL=$(read_json "$MANIFEST_TMP" url)
  EXPECTED=$(read_json "$MANIFEST_TMP" sha256 | tr '[:upper:]' '[:lower:]')

  if ! printf '%s\n' "$VERSION" | /usr/bin/grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then
    echo "Invalid $PLATFORM release version: $VERSION" >&2
    return 2
  fi
  case "$ARTIFACT_URL" in
    https://*) ;;
    *) echo "Invalid $PLATFORM artifact URL (must be https): $ARTIFACT_URL" >&2; return 2 ;;
  esac
  case "$ARTIFACT_URL" in
    "$PUBLIC_BASE/releases/$VERSION/"*) ;;
    *) echo "Invalid $PLATFORM artifact URL (origin mismatch or invalid path): $ARTIFACT_URL" >&2; return 2 ;;
  esac
  if ! printf '%s\n' "$EXPECTED" | /usr/bin/grep -Eq '^[0-9a-f]{64}$'; then
    echo "Invalid $PLATFORM checksum." >&2
    return 2
  fi

  ARTIFACT_NAME=$(basename "${ARTIFACT_URL%%\?*}")
  RELEASE_DIR="$DIST/releases/$VERSION"
  TARGET_ARTIFACT="$RELEASE_DIR/$ARTIFACT_NAME"
  TARGET_INSTALLER="$DIST/install/$INSTALLER"
  TARGET_MANIFEST="$DIST/releases/latest/$PLATFORM.json"

  LOCAL_VERSION=
  if [ -f "$TARGET_MANIFEST" ]; then
    LOCAL_VERSION=$(read_json "$TARGET_MANIFEST" version)
  fi

  if [ "$LOCAL_VERSION" = "$VERSION" ] && [ -f "$TARGET_ARTIFACT" ] && [ -f "$TARGET_INSTALLER" ]; then
    LOCAL_SHA=$(/usr/bin/shasum -a 256 "$TARGET_ARTIFACT" | awk '{print $1}')
    if [ "$LOCAL_SHA" = "$EXPECTED" ]; then
      return 0
    fi
  fi

  ARTIFACT_TMP="$TMP/$ARTIFACT_NAME"
  /usr/bin/curl -fsS --proto '=https' --tlsv1.2 --retry 3 --connect-timeout 15 --max-time 300 "$ARTIFACT_URL" -o "$ARTIFACT_TMP"
  ACTUAL=$(/usr/bin/shasum -a 256 "$ARTIFACT_TMP" | awk '{print $1}')
  if [ "$ACTUAL" != "$EXPECTED" ]; then
    echo "$PLATFORM artifact checksum mismatch. Expected $EXPECTED, got $ACTUAL" >&2
    return 3
  fi

  INSTALLER_TMP="$TMP/$INSTALLER"
  /usr/bin/curl -fsS --proto '=https' --tlsv1.2 --retry 3 --connect-timeout 10 --max-time 30 \
    -H 'Cache-Control: no-cache' \
    "$PUBLIC_BASE/install/$INSTALLER?t=$STAMP" \
    -o "$INSTALLER_TMP"

  if ! "$NODE_BIN" "$SIGNING_SCRIPT" verify --manifest "$MANIFEST_TMP" --public "$SIGNING_PUB" --installer "$INSTALLER_TMP" >/dev/null 2>&1; then
    echo "$PLATFORM installer checksum/signature verification failed." >&2
    return 3
  fi

  mkdir -p "$RELEASE_DIR" "$DIST/install" "$DIST/releases/latest"

  if [ -f "$TARGET_ARTIFACT" ]; then
    EXISTING=$(/usr/bin/shasum -a 256 "$TARGET_ARTIFACT" | awk '{print $1}')
    if [ "$EXISTING" != "$EXPECTED" ]; then
      echo "Refusing to replace immutable release artifact with different content: $TARGET_ARTIFACT" >&2
      return 4
    fi
  else
    mv "$ARTIFACT_TMP" "$TARGET_ARTIFACT"
  fi

  mv "$INSTALLER_TMP" "$TARGET_INSTALLER"
  mv "$MANIFEST_TMP" "$TARGET_MANIFEST"
}

sync_platform windows windows.ps1
sync_platform macos macos.sh

echo "Nomsod MCP distribution mirror synchronized."

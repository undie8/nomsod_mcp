#!/bin/sh
set -eu

ROOT=${1:-}
if [ -z "$ROOT" ]; then
  ROOT=$(cd "$(dirname "$0")/../.." && pwd)
fi

SOURCE="$ROOT/scripts/macos/NomsodMiniMenuBar.swift"
OUT_DIR="$ROOT/dist/mini-tray"
OUT_BIN="$OUT_DIR/NomsodMiniMenuBar"

if [ ! -f "$SOURCE" ]; then
  echo "Missing source file: $SOURCE" >&2
  exit 3
fi

mkdir -p "$OUT_DIR"
echo "Compiling Nomsod Mini Menu Bar..."
/usr/bin/swiftc -parse-as-library -O "$SOURCE" -o "$OUT_BIN.tmp" -framework Cocoa -framework CryptoKit
chmod 755 "$OUT_BIN.tmp"
/usr/bin/codesign --force --sign - --identifier "net.nomsod.mini.control" "$OUT_BIN.tmp"
mv -f "$OUT_BIN.tmp" "$OUT_BIN"
echo "Built: $OUT_BIN ($(uname -m))"

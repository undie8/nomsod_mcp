#!/bin/sh
set -eu

MODE=both
NO_START=0
SYSTEM_SUPERVISOR=0
DRY_RUN=0
SKIP_CONFIG_CHECK=0
SKIP_CUA_DRIVER=0
SKIP_SSH_MESH=0

if [ "$#" -gt 0 ]; then
  case "$1" in
    both|supervisor|agent)
      MODE=$1
      shift
      ;;
  esac
fi

while [ "$#" -gt 0 ]; do
  case "$1" in
    --no-start) NO_START=1 ;;
    --system-supervisor) SYSTEM_SUPERVISOR=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --skip-config-check) SKIP_CONFIG_CHECK=1 ;;
    --skip-cua-driver) SKIP_CUA_DRIVER=1 ;;
    --skip-ssh-mesh) SKIP_SSH_MESH=1 ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
  shift
done

if [ "$SKIP_CONFIG_CHECK" -eq 1 ] && [ "$DRY_RUN" -ne 1 ]; then
  echo "--skip-config-check is allowed only with --dry-run" >&2
  exit 2
fi

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
UID_NUM=$(id -u)
DOMAIN="gui/$UID_NUM"
LAUNCH_DIR="$HOME/Library/LaunchAgents"
SERVICE_DIR="$ROOT/data/service"
LOG_DIR="$ROOT/data/logs"

mkdir -p "$LAUNCH_DIR" "$SERVICE_DIR" "$LOG_DIR"

if [ "$SKIP_CONFIG_CHECK" -ne 1 ]; then
  if [ ! -f "$ROOT/.env" ]; then
    echo "Missing $ROOT/.env. Copy .env.example to .env and configure Nomsod first." >&2
    exit 2
  fi

  if [ "$MODE" = "both" ] || [ "$MODE" = "supervisor" ]; then
    if grep -q 'change-me-long-random-secret\|change-me-separate-pairing-token' "$ROOT/.env"; then
      echo ".env still contains example secrets." >&2
      exit 2
    fi
  fi
fi

resolve_node() {
  if [ -n "${NOMSOD_NODE_BIN:-}" ] && [ -x "$NOMSOD_NODE_BIN" ]; then
    printf '%s' "$NOMSOD_NODE_BIN"
    return
  fi

  for candidate in     "$ROOT/.runtime/node/bin/node"     /opt/homebrew/bin/node     /usr/local/bin/node
  do
    if [ -x "$candidate" ]; then
      printf '%s' "$candidate"
      return
    fi
  done

  if command -v node >/dev/null 2>&1; then
    command -v node
    return
  fi

  "$ROOT/scripts/macos/ensure-node.sh" >/dev/null
  printf '%s' "$ROOT/.runtime/node/bin/node"
}

NODE=$(resolve_node)
NODE_DIR=$(dirname "$NODE")
PATH="$NODE_DIR:$PATH"
export PATH
NPM=$(command -v npm 2>/dev/null || true)

if [ -z "$NPM" ]; then
  echo "npm was not found next to resolved Node: $NODE" >&2
  exit 3
fi

cd "$ROOT"
"$NODE" --version
if [ "$DRY_RUN" -eq 1 ]; then
  echo "[dry-run] would run npm ci --ignore-scripts, npm run build, and build-control.sh"
else
  LOCK_STAMP="$ROOT/node_modules/.nomsod-lock.sha256"
  RELEASE_UTILS="$ROOT/scripts/release/release-utils.mjs"
  CURRENT_LOCK_HASH=""
  SKIP_NPM_CI=0
  if [ -f "$ROOT/package-lock.json" ] && [ -f "$RELEASE_UTILS" ]; then
    RAW_HASH=$("$NODE" "$RELEASE_UTILS" lock-hash "$ROOT/package-lock.json" 2>/dev/null || true)
    if printf '%s\n' "$RAW_HASH" | grep -Eq '^[0-9a-f]{64}$'; then
      CURRENT_LOCK_HASH=$RAW_HASH
    fi
  fi
  if [ "${NOMSOD_FORCE_NPM_CI:-0}" != "1" ] && [ -n "$CURRENT_LOCK_HASH" ] && [ -d "$ROOT/node_modules" ] && [ -x "$ROOT/node_modules/.bin/tsc" ] && [ -f "$LOCK_STAMP" ]; then
    SAVED_LOCK_HASH=$(tr -d ' \r\n\t' < "$LOCK_STAMP" 2>/dev/null || true)
    if [ "$SAVED_LOCK_HASH" = "$CURRENT_LOCK_HASH" ]; then
      SKIP_NPM_CI=1
    fi
  fi
  run_npm_install() {
    if [ -f "$ROOT/package-lock.json" ]; then
      "$NPM" ci --ignore-scripts --no-fund --no-audit
      if [ -n "$CURRENT_LOCK_HASH" ] && [ -d "$ROOT/node_modules" ]; then
        TMP_STAMP="${LOCK_STAMP}.tmp.$$"
        (printf '%s\n' "$CURRENT_LOCK_HASH" > "$TMP_STAMP" && mv -f "$TMP_STAMP" "$LOCK_STAMP") 2>/dev/null || rm -f "$TMP_STAMP" 2>/dev/null || true
      fi
    else
      "$NPM" install --ignore-scripts --no-fund --no-audit
    fi
  }
  if [ "$SKIP_NPM_CI" -eq 1 ]; then
    echo "Skipping npm ci (normalized package-lock.json hash unchanged)."
  else
    run_npm_install
  fi
  if ! "$NPM" run build; then
    if [ "$SKIP_NPM_CI" -eq 1 ]; then
      echo "WARN: build failed after skipping npm ci; retrying once with a clean install." >&2
      run_npm_install
      "$NPM" run build
    else
      exit 1
    fi
  fi

  echo "Building Nomsod MCP Control..."
  /bin/sh "$ROOT/scripts/macos/build-control.sh" "$ROOT"
  chmod 700 "$ROOT/scripts/macos/Nomsod MCP Updater" 2>/dev/null || true
fi

RUNTIME_DIR="$ROOT/.runtime"
ROLE_APP_DIR="$RUNTIME_DIR/apps"
CONTROL_APP="$HOME/Applications/Nomsod MCP.app"
CONTROL_BIN="$CONTROL_APP/Contents/MacOS/Nomsod MCP Control"
ROLE_ICON="$CONTROL_APP/Contents/Resources/AppIcon.icns"

if [ "$DRY_RUN" -ne 1 ]; then
  mkdir -p "$ROLE_APP_DIR"
fi
NODE_SHA=$(/usr/bin/shasum -a 256 "$NODE" | awk '{print $1}')

make_role_app() {
  ROLE_NAME=$1
  BUNDLE_ID=$2
  APP="$ROLE_APP_DIR/$ROLE_NAME.app"
  CONTENTS="$APP/Contents"
  MACOS="$CONTENTS/MacOS"
  RESOURCES="$CONTENTS/Resources"
  BINARY="$MACOS/$ROLE_NAME"
  STAMP="$ROLE_APP_DIR/.$BUNDLE_ID.node.sha256"

  if [ "$DRY_RUN" -eq 1 ]; then
    printf '%s' "$BINARY"
    return
  fi

  # Preserve the existing signed role app bundle whenever the underlying Node
  # binary is unchanged and the signature is still valid. Rebuilding and ad-hoc
  # re-signing changes the CDHash on every update, causing macOS TCC to revoke
  # Screen Recording and Accessibility permissions.
  if [ "${NOMSOD_REBUILD_ROLE_APPS:-0}" != "1" ] \
    && [ -x "$BINARY" ] \
    && [ -f "$CONTENTS/Info.plist" ] \
    && [ -f "$STAMP" ] \
    && [ "$(cat "$STAMP" 2>/dev/null || true)" = "$NODE_SHA" ] \
    && [ "$(/usr/bin/plutil -extract CFBundleIdentifier raw -o - "$CONTENTS/Info.plist" 2>/dev/null || true)" = "$BUNDLE_ID" ] \
    && /usr/bin/codesign --verify --deep --strict "$APP" >/dev/null 2>&1; then
    printf '%s' "$BINARY"
    return
  fi

  rm -rf "$APP"
  mkdir -p "$MACOS" "$RESOURCES"

  if cp -c "$NODE" "$BINARY" 2>/dev/null; then
    :
  else
    cp "$NODE" "$BINARY"
  fi
  chmod +x "$BINARY"
  cp "$ROLE_ICON" "$RESOURCES/AppIcon.icns"

  cat > "$CONTENTS/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>$ROLE_NAME</string>
  <key>CFBundleIdentifier</key>
  <string>$BUNDLE_ID</string>
  <key>CFBundleName</key>
  <string>$ROLE_NAME</string>
  <key>CFBundleDisplayName</key>
  <string>$ROLE_NAME</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>LSBackgroundOnly</key>
  <true/>
</dict>
</plist>
EOF

  /usr/bin/plutil -lint "$CONTENTS/Info.plist" >/dev/null
  SIGN_IDENTITY="${NOMSOD_MACOS_SIGN_IDENTITY:--}"
  /usr/bin/codesign --force --deep --sign "$SIGN_IDENTITY" --identifier "$BUNDLE_ID" "$APP" >/dev/null
  printf '%s\n' "$NODE_SHA" > "$STAMP"
  LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
  if [ -x "$LSREGISTER" ]; then "$LSREGISTER" -f "$APP" >/dev/null 2>&1 || true; fi
  printf '%s' "$BINARY"
}

SUPERVISOR_NODE=$(make_role_app "Nomsod MCP Supervisor" "net.nomsod.mcp.supervisor")
GATEWAY_NODE=$(make_role_app "Nomsod MCP Gateway" "net.nomsod.mcp.gateway")
AGENT_NODE=$(make_role_app "Nomsod MCP Agent" "net.nomsod.mcp.agent")
WORKER_NODE=$(make_role_app "Nomsod MCP Worker" "net.nomsod.mcp.worker")

set_env_value() {
  KEY=$1
  VALUE=$2
  FILE="$ROOT/.env"
  OLD_UMASK=$(umask)
  umask 077
  TMP=$(mktemp "$FILE.tmp.XXXXXX")
  umask "$OLD_UMASK"
  awk -F= -v key="$KEY" -v value="$VALUE" '
    BEGIN { found=0 }
    $1==key { print key "=" value; found=1; next }
    { print }
    END { if (!found) print key "=" value }
  ' "$FILE" > "$TMP"
  chmod 600 "$TMP"
  mv "$TMP" "$FILE"
  chmod 600 "$FILE"
}

if [ "$DRY_RUN" -ne 1 ]; then
  set_env_value NOMSOD_GATEWAY_EXECUTABLE "$GATEWAY_NODE"
  set_env_value NOMSOD_WORKER_EXECUTABLE "$WORKER_NODE"
fi

echo "Supervisor process: $SUPERVISOR_NODE"
echo "Gateway process: $GATEWAY_NODE"
echo "Agent process: $AGENT_NODE"
echo "Worker process: $WORKER_NODE"
echo "Control app: $CONTROL_APP"
xml_escape() {
  printf '%s' "$1" |
    sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g' -e "s/'/\&apos;/g"
}

write_plist() {
  LABEL=$1
  SCRIPT=$2
  OUT=$3
  ERR=$4
  PLIST=$5
  EXECUTABLE=$6
  ASSOCIATED_BUNDLE_ID=$7
  RUN_USER=${8:-}

  NODE_X=$(xml_escape "$EXECUTABLE")
  SCRIPT_X=$(xml_escape "$SCRIPT")
  ROOT_X=$(xml_escape "$ROOT")
  OUT_X=$(xml_escape "$OUT")
  ERR_X=$(xml_escape "$ERR")
  LABEL_X=$(xml_escape "$LABEL")
  ASSOCIATED_X=$(xml_escape "$ASSOCIATED_BUNDLE_ID")

  USER_XML=""
  if [ -n "$RUN_USER" ]; then
    RUN_USER_X=$(xml_escape "$RUN_USER")
    USER_XML="  <key>UserName</key>
  <string>$RUN_USER_X</string>"
  fi

  ABANDON_PG_XML=""
  if [ "$LABEL" = "com.nomsod.mcp.supervisor" ]; then
    ABANDON_PG_XML="  <key>AbandonProcessGroup</key>
  <true/>"
  fi

  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL_X</string>
${USER_XML}
  <key>AssociatedBundleIdentifiers</key>
  <array>
    <string>$ASSOCIATED_X</string>
  </array>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_X</string>
    <string>$SCRIPT_X</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$ROOT_X</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>ProcessType</key>
  <string>Background</string>
${ABANDON_PG_XML}
  <key>StandardOutPath</key>
  <string>$OUT_X</string>
  <key>StandardErrorPath</key>
  <string>$ERR_X</string>
</dict>
</plist>
EOF
}

validate_plist() {
  PLIST=$1
  /usr/bin/plutil -lint "$PLIST"
}

stop_lingering_script() {
  TARGET_SCRIPT=$1
  [ -n "$TARGET_SCRIPT" ] || return 0
  PIDS=$(/bin/ps -eo pid=,args= 2>/dev/null | /usr/bin/grep -F -- "$TARGET_SCRIPT" | /usr/bin/awk -v self="$$" '$1 != self && $2 !~ /grep$/ { print $1 }' || true)
  [ -n "$PIDS" ] || return 0

  WAIT=0
  while [ "$WAIT" -lt 20 ]; do
    ALIVE=""
    for PID in $PIDS; do
      [ "$PID" = "$$" ] && continue
      if kill -0 "$PID" 2>/dev/null; then
        ALIVE="$ALIVE $PID"
      fi
    done
    [ -z "$ALIVE" ] && return 0
    WAIT=$((WAIT + 1))
    sleep 0.25
  done

  for PID in $ALIVE; do
    kill -TERM "$PID" 2>/dev/null || true
  done
  WAIT=0
  while [ "$WAIT" -lt 12 ]; do
    STILL=""
    for PID in $ALIVE; do
      if kill -0 "$PID" 2>/dev/null; then
        STILL="$STILL $PID"
      fi
    done
    [ -z "$STILL" ] && return 0
    ALIVE="$STILL"
    WAIT=$((WAIT + 1))
    sleep 0.25
  done

  for PID in $ALIVE; do
    kill -KILL "$PID" 2>/dev/null || true
  done
  sleep 0.5
}

install_user_agent() {
  LABEL=$1
  SCRIPT=$2
  NAME=$3
  TARGET_PLIST="$LAUNCH_DIR/$LABEL.plist"
  if [ "$DRY_RUN" -eq 1 ]; then
    PLIST="$SERVICE_DIR/$LABEL.dry-run.plist"
  else
    PLIST="$TARGET_PLIST"
  fi

  EXECUTABLE=$4
  BUNDLE_ID=$5

  write_plist "$LABEL" "$SCRIPT" "$LOG_DIR/launchd-$NAME.out.log" "$LOG_DIR/launchd-$NAME.err.log" "$PLIST" "$EXECUTABLE" "$BUNDLE_ID"
  validate_plist "$PLIST"

  if [ "$DRY_RUN" -eq 1 ]; then
    rm -f "$PLIST"
    echo "[dry-run] would install $LABEL to $TARGET_PLIST"
    return
  fi

  if [ "$NO_START" -eq 0 ]; then
    if /bin/launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
      /bin/launchctl bootout "$DOMAIN/$LABEL" >/dev/null 2>&1 || true

      WAIT=0
      while /bin/launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; do
        WAIT=$((WAIT + 1))
        if [ "$WAIT" -ge 20 ]; then
          echo "Timed out waiting for $LABEL to unload." >&2
          break
        fi
        sleep 0.25
      done
    fi

    # launchctl bootout unregisters the job asynchronously while the previous process
    # may still hold sockets (causing EADDRINUSE restart loops on bootstrap).
    stop_lingering_script "$SCRIPT"

    ATTEMPT=1
    while :; do
      if /bin/launchctl bootstrap "$DOMAIN" "$PLIST"; then
        /bin/launchctl kickstart -k "$DOMAIN/$LABEL" 2>/dev/null || true
        break
      fi
      if [ "$ATTEMPT" -ge 3 ]; then
        echo "Failed to bootstrap $LABEL." >&2
        exit 4
      fi
      ATTEMPT=$((ATTEMPT + 1))
      sleep 1
    done
  fi
}

if [ "$DRY_RUN" -ne 1 ] && [ "$NO_START" -eq 0 ]; then
  rm -f "$ROOT/data/runtime-state.json" "$ROOT/data/agent-runtime-state.json"
fi

if [ "$MODE" = "both" ] || [ "$MODE" = "supervisor" ]; then
  if [ -f "$ROOT/scripts/macos/install-cloudflared-background.sh" ]; then
    if [ "$DRY_RUN" -ne 1 ]; then
      CF_NO_START=$NO_START
      if [ "${NOMSOD_TUNNEL_DRAINED_FOR_UPDATE:-0}" = "1" ]; then
        CF_NO_START=1
      fi
      /bin/sh "$ROOT/scripts/macos/install-cloudflared-background.sh" "$ROOT" "$CF_NO_START"
    else
      echo "[dry-run] would run $ROOT/scripts/macos/install-cloudflared-background.sh"
    fi
  fi
fi

CONTROL_LABEL=com.nomsod.mcp.control
TARGET_CONTROL_PLIST="$LAUNCH_DIR/$CONTROL_LABEL.plist"
if [ "$DRY_RUN" -eq 1 ]; then
  CONTROL_PLIST="$SERVICE_DIR/$CONTROL_LABEL.dry-run.plist"
else
  CONTROL_PLIST="$TARGET_CONTROL_PLIST"
fi
CONTROL_BIN_X=$(xml_escape "$CONTROL_BIN")
ROOT_X=$(xml_escape "$ROOT")
CONTROL_OUT_X=$(xml_escape "$LOG_DIR/launchd-control.out.log")
CONTROL_ERR_X=$(xml_escape "$LOG_DIR/launchd-control.err.log")

cat > "$CONTROL_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$CONTROL_LABEL</string>
  <key>AssociatedBundleIdentifiers</key>
  <array>
    <string>net.nomsod.mcp.control</string>
  </array>
  <key>ProgramArguments</key>
  <array>
    <string>$CONTROL_BIN_X</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$ROOT_X</string>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>$CONTROL_OUT_X</string>
  <key>StandardErrorPath</key>
  <string>$CONTROL_ERR_X</string>
</dict>
</plist>
EOF

validate_plist "$CONTROL_PLIST"

if [ "$DRY_RUN" -eq 1 ]; then
  rm -f "$CONTROL_PLIST"
  echo "[dry-run] would install $CONTROL_LABEL to $TARGET_CONTROL_PLIST"
else
  if [ "$NO_START" -eq 0 ]; then
    if /bin/launchctl print "$DOMAIN/$CONTROL_LABEL" >/dev/null 2>&1; then
      /bin/launchctl bootout "$DOMAIN/$CONTROL_LABEL" >/dev/null 2>&1 || true

      WAIT=0
      while /bin/launchctl print "$DOMAIN/$CONTROL_LABEL" >/dev/null 2>&1; do
        WAIT=$((WAIT + 1))
        if [ "$WAIT" -ge 20 ]; then
          break
        fi
        sleep 0.25
      done
    fi

    ATTEMPT=1
    while :; do
      if /bin/launchctl bootstrap "$DOMAIN" "$CONTROL_PLIST"; then
        /bin/launchctl kickstart -k "$DOMAIN/$CONTROL_LABEL" 2>/dev/null || true
        break
      fi
      if [ "$ATTEMPT" -ge 3 ]; then
        echo "Failed to bootstrap $CONTROL_LABEL." >&2
        break
      fi
      ATTEMPT=$((ATTEMPT + 1))
      sleep 1
    done
  fi
fi

# Updater and watchdog are now owned by the Supervisor process.
# Remove the legacy LaunchAgent plists so Login Items contains only
# Supervisor, Agent, and Control.
for LEGACY_LABEL in com.nomsod.mcp.updater com.nomsod.mcp.watchdog; do
  LEGACY_PLIST="$LAUNCH_DIR/$LEGACY_LABEL.plist"
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "[dry-run] would remove legacy $LEGACY_LABEL"
    continue
  fi

  rm -f "$LEGACY_PLIST"
  if [ "${NOMSOD_UPDATE_IN_PROGRESS:-0}" != "1" ] || [ "$LEGACY_LABEL" != "com.nomsod.mcp.updater" ]; then
    /bin/launchctl bootout "$DOMAIN/$LEGACY_LABEL" >/dev/null 2>&1 || true
  fi
done

if [ "$MODE" = "both" ] || [ "$MODE" = "agent" ]; then
  CUA_ENSURE="$ROOT/scripts/macos/ensure-cua-driver.sh"
  SKIP_CUA_ENV=$(printf '%s' "${NOMSOD_SKIP_CUA_INSTALL:-}" | tr '[:upper:]' '[:lower:]' | tr -d ' \r\n\t')
  if [ "$SKIP_CUA_DRIVER" -eq 1 ] || [ "$SKIP_CUA_ENV" = "1" ] || [ "$SKIP_CUA_ENV" = "true" ] || [ "$SKIP_CUA_ENV" = "yes" ] || [ "$SKIP_CUA_ENV" = "on" ]; then
    echo "Skipping Cua Driver install."
  elif [ -f "$CUA_ENSURE" ]; then
    if [ "$DRY_RUN" -eq 1 ]; then
      echo "[dry-run] would ensure Cua Driver (best-effort) via $CUA_ENSURE"
    else
      if ! /bin/sh "$CUA_ENSURE"; then
        echo "WARN: best-effort Cua Driver install failed; continuing Nomsod MCP setup." >&2
      fi
    fi
  fi

  SSH_MESH_ENSURE="$ROOT/scripts/macos/ensure-ssh-mesh.sh"
  SKIP_SSH_ENV=$(printf '%s' "${NOMSOD_SKIP_SSH_MESH:-}" | tr '[:upper:]' '[:lower:]' | tr -d ' \r\n\t')
  if [ "$SKIP_SSH_MESH" -eq 1 ] || [ "$SKIP_SSH_ENV" = "1" ] || [ "$SKIP_SSH_ENV" = "true" ] || [ "$SKIP_SSH_ENV" = "yes" ] || [ "$SKIP_SSH_ENV" = "on" ]; then
    echo "Skipping SSH Mesh setup."
  elif [ -f "$SSH_MESH_ENSURE" ]; then
    if [ "$DRY_RUN" -eq 1 ]; then
      echo "[dry-run] would ensure SSH Mesh (best-effort) via $SSH_MESH_ENSURE"
    else
      if ! /bin/sh "$SSH_MESH_ENSURE"; then
        echo "WARN: best-effort SSH Mesh setup failed; continuing Nomsod MCP setup." >&2
      fi
    fi
  fi
fi

if [ "$DRY_RUN" -ne 1 ]; then
  printf '%s\n' "$MODE" > "$ROOT/data/install-role.txt"
  chmod 600 "$ROOT/data/install-role.txt"
fi

# Start Agent just before Supervisor so it does not spend CUA/SSH setup time
# retrying against a stopped Supervisor, while still keeping Supervisor last
# so self-triggered updates finish configuring all other services first.
if [ "$MODE" = "both" ] || [ "$MODE" = "agent" ]; then
  install_user_agent com.nomsod.mcp.agent "$ROOT/dist/bootstrap/agent.js" agent "$AGENT_NODE" "net.nomsod.mcp.agent"
fi

# Install and restart Supervisor last so self-triggered updates finish configuring
# Agent, Control, Cloudflared, and install-role.txt before Supervisor cycles.
if [ "$MODE" = "both" ] || [ "$MODE" = "supervisor" ]; then
  if [ "$SYSTEM_SUPERVISOR" -eq 1 ]; then
    LABEL=com.nomsod.mcp.supervisor
    TEMP="$SERVICE_DIR/$LABEL.plist"
    TARGET_USER="${SUDO_USER:-}"
    if [ -z "$TARGET_USER" ] || [ "$TARGET_USER" = "root" ]; then
      TARGET_USER=$(/usr/bin/stat -f '%Su' "$ROOT" 2>/dev/null || id -un)
    fi
    if [ -z "$TARGET_USER" ] || [ "$TARGET_USER" = "root" ]; then
      echo "Refusing to install system LaunchDaemon $LABEL without a non-root UserName." >&2
      exit 2
    fi
    write_plist "$LABEL" "$ROOT/dist/bootstrap/supervisor.js" "$LOG_DIR/launchd-supervisor.out.log" "$LOG_DIR/launchd-supervisor.err.log" "$TEMP" "$SUPERVISOR_NODE" "net.nomsod.mcp.supervisor" "$TARGET_USER"
    validate_plist "$TEMP"

    if [ "$DRY_RUN" -eq 1 ]; then
      echo "[dry-run] would install system LaunchDaemon $LABEL"
    else
      sudo /bin/launchctl bootout "system/$LABEL" >/dev/null 2>&1 || true
      sudo cp "$TEMP" "/Library/LaunchDaemons/$LABEL.plist"
      sudo chown root:wheel "/Library/LaunchDaemons/$LABEL.plist"
      sudo chmod 644 "/Library/LaunchDaemons/$LABEL.plist"

      if [ "$NO_START" -eq 0 ]; then
        sudo /bin/launchctl bootstrap system "/Library/LaunchDaemons/$LABEL.plist"
      fi
    fi
  elif [ -f "/Library/LaunchDaemons/com.nomsod.mcp.supervisor.plist" ] || /bin/launchctl print "system/com.nomsod.mcp.supervisor" >/dev/null 2>&1; then
    USER_SUPERVISOR_PLIST="$LAUNCH_DIR/com.nomsod.mcp.supervisor.plist"
    if [ "$DRY_RUN" -eq 1 ]; then
      echo "[dry-run] preserving existing system LaunchDaemon com.nomsod.mcp.supervisor (skipping duplicate user LaunchAgent)"
    else
      if ! /bin/launchctl print "system/com.nomsod.mcp.supervisor" >/dev/null 2>&1; then
        echo "WARN: /Library/LaunchDaemons/com.nomsod.mcp.supervisor.plist exists on disk but is not loaded in the system domain." >&2
      fi
      if /bin/launchctl print "$DOMAIN/com.nomsod.mcp.supervisor" >/dev/null 2>&1; then
        /bin/launchctl bootout "$DOMAIN/com.nomsod.mcp.supervisor" >/dev/null 2>&1 || true
      fi
      rm -f "$USER_SUPERVISOR_PLIST"
      if [ "$NO_START" -eq 0 ]; then
        # Recycle the running system-domain Supervisor so launchd KeepAlive respawns it with the updated dist without requiring sudo.
        stop_lingering_script "$ROOT/dist/bootstrap/supervisor.js"
      fi
      echo "Preserved existing system LaunchDaemon com.nomsod.mcp.supervisor (skipped duplicate user LaunchAgent)."
    fi
  else
    install_user_agent com.nomsod.mcp.supervisor "$ROOT/dist/bootstrap/supervisor.js" supervisor "$SUPERVISOR_NODE" "net.nomsod.mcp.supervisor"
  fi
fi

echo "Nomsod MCP macOS launch services prepared."
echo "Project: $ROOT"
echo "Node runtime: $NODE"

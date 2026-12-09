#!/bin/sh
set -u

MODE=both
if [ "$#" -gt 0 ]; then MODE=$1; fi

UID_NUM=$(id -u)
DOMAIN="gui/$UID_NUM"
LAUNCH_DIR="$HOME/Library/LaunchAgents"
SYSTEM_LABEL=com.nomsod.mcp.supervisor
SYSTEM_PLIST="/Library/LaunchDaemons/$SYSTEM_LABEL.plist"

remove_user() {
  LABEL=$1
  /bin/launchctl bootout "$DOMAIN/$LABEL" >/dev/null 2>&1 || true
  rm -f "$LAUNCH_DIR/$LABEL.plist"
}

remove_system_supervisor_if_present() {
  if [ -f "$SYSTEM_PLIST" ] || /bin/launchctl print "system/$SYSTEM_LABEL" >/dev/null 2>&1; then
    sudo /bin/launchctl bootout "system/$SYSTEM_LABEL" >/dev/null 2>&1 || true
    sudo rm -f "$SYSTEM_PLIST"
  fi
}

if [ "$MODE" = "both" ] || [ "$MODE" = "supervisor" ]; then
  remove_user com.nomsod.mcp.supervisor
  remove_system_supervisor_if_present
  remove_user com.nomsod.mcp.cloudflared
fi

if [ "$MODE" = "both" ] || [ "$MODE" = "agent" ]; then
  remove_user com.nomsod.mcp.agent
fi

REMOVE_SHARED=0
if [ "$MODE" = "both" ]; then
  REMOVE_SHARED=1
elif [ "$MODE" = "supervisor" ]; then
  if [ ! -f "$LAUNCH_DIR/com.nomsod.mcp.agent.plist" ]; then
    REMOVE_SHARED=1
  fi
elif [ "$MODE" = "agent" ]; then
  if [ ! -f "$LAUNCH_DIR/com.nomsod.mcp.supervisor.plist" ] && [ ! -f "$SYSTEM_PLIST" ]; then
    REMOVE_SHARED=1
  fi
fi

if [ "$REMOVE_SHARED" -eq 1 ]; then
  remove_user com.nomsod.mcp.control
  remove_user com.nomsod.mcp.updater
  remove_user com.nomsod.mcp.watchdog
fi

echo "Nomsod data, releases, .env and device identity were preserved."

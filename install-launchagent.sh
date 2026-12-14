#!/bin/zsh
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="$HOME/Library/Application Support/reMarkable-Sink"
LOG_DIR="$HOME/Library/Logs/reMarkable-Sink"
PLIST_NAME="com.remarkable-sink.hmenzagh.plist"
LABEL="com.remarkable-sink.hmenzagh"

mkdir -p "$APP_DIR/src" "$APP_DIR/bin" "$LOG_DIR" "$HOME/Library/LaunchAgents"

# Sync runtime files outside ~/Documents so macOS TCC never blocks launchd after reboot
cp "$REPO_DIR/package.json" "$REPO_DIR/index.js" "$REPO_DIR/.env" "$APP_DIR/"
cp "$REPO_DIR/src/"*.js "$APP_DIR/src/"
if [[ -x "$REPO_DIR/bin/rmapi" ]]; then
  cp "$REPO_DIR/bin/rmapi" "$APP_DIR/bin/rmapi"
  chmod +x "$APP_DIR/bin/rmapi"
fi

# Point PATH_TO_RMAPI inside APP_DIR/.env to the TCC-free bin copy
sed -i '' "s|^PATH_TO_RMAPI=.*|PATH_TO_RMAPI='$APP_DIR/bin/rmapi'|" "$APP_DIR/.env"

cp "$REPO_DIR/$PLIST_NAME" "$HOME/Library/LaunchAgents/$PLIST_NAME"

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
sleep 1
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/$PLIST_NAME"
launchctl enable "gui/$(id -u)/$LABEL"

echo "Installed and started $LABEL"
echo "Logs: $LOG_DIR/sink.out.log"

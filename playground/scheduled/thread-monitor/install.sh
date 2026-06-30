#!/usr/bin/env zsh
# Install thread-monitor: copy the script to ~/.thread-monitor and schedule it via
# a per-user launchd LaunchAgent. A LaunchAgent runs inside your GUI login session,
# so the osascript banners actually appear (a cron job runs outside it and the
# notifications get swallowed). Idempotent: re-running refreshes the script + plist
# and reloads the agent.
set -euo pipefail

STATE_DIR="$HOME/.thread-monitor"
SRC_DIR="${0:A:h}"
BUN="$(command -v bun)"
LABEL="com.bpruss.thread-monitor"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
INTERVAL=300  # seconds between runs

mkdir -p "$STATE_DIR" "$HOME/Library/LaunchAgents"
cp "$SRC_DIR/monitor.ts" "$STATE_DIR/monitor.ts"

cat > "$PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$BUN</string>
    <string>$STATE_DIR/monitor.ts</string>
  </array>
  <key>StartInterval</key><integer>$INTERVAL</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$STATE_DIR/run.log</string>
  <key>StandardErrorPath</key><string>$STATE_DIR/run.log</string>
</dict>
</plist>
PLIST_EOF

# Reload (unload-then-load is naturally idempotent). RunAtLoad fires one run now.
launchctl unload "$PLIST" 2>/dev/null || true
launchctl load -w "$PLIST"

echo "thread-monitor: scheduled via launchd ($LABEL), every $((INTERVAL / 60)) min."
echo "thread-monitor: installed to $STATE_DIR. Snapshot: $STATE_DIR/status.txt"

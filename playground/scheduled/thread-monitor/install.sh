#!/usr/bin/env zsh
# Install thread-monitor: copy the script to ~/.thread-monitor and schedule it.
set -euo pipefail

STATE_DIR="$HOME/.thread-monitor"
SRC_DIR="${0:A:h}"
BUN="$(command -v bun)"
MARKER="# thread-monitor (workshop block 4)"

mkdir -p "$STATE_DIR"
cp "$SRC_DIR/monitor.ts" "$STATE_DIR/monitor.ts"

if crontab -l 2>/dev/null | grep -qF "$MARKER"; then
  echo "thread-monitor: crontab entry already present, leaving it."
else
  { crontab -l 2>/dev/null; \
    echo "$MARKER"; \
    echo "*/5 * * * * $BUN $STATE_DIR/monitor.ts >> $STATE_DIR/cron.log 2>&1"; \
  } | crontab -
  echo "thread-monitor: scheduled every 5 minutes."
fi

echo "thread-monitor: installed to $STATE_DIR. Snapshot: $STATE_DIR/status.txt"

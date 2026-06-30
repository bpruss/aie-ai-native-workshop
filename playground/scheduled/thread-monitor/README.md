# thread-monitor

Local scheduled job (every 5 min) that inventories active Claude Code + Codex threads,
flags the ones **waiting on you**, writes a snapshot to `~/.thread-monitor/status.txt`,
and fires a macOS banner when a thread newly needs attention. Reads only transcript
**tails** — never whole files — so a multi-GB session can't choke it.

Scheduled via a per-user **launchd LaunchAgent** (not cron): a LaunchAgent runs inside
your GUI login session, so the banners actually appear — notifications fired from cron
run outside the session and get swallowed.

## Install
    ./install.sh          # copies monitor.ts to ~/.thread-monitor, writes the LaunchAgent, loads it

## Use
    cat ~/.thread-monitor/status.txt    # current inventory, refreshed every 5 min
    bun ~/.thread-monitor/monitor.ts    # run once, now
    tail -f ~/.thread-monitor/run.log   # what the scheduled runs are doing

## Tune
Edit the constants at the top of `monitor.ts` (`WORKING_MS`, `IDLE_MS`,
`COLLECT_WINDOW_MS`) and re-run `./install.sh` to push the change and reload the agent.

## Uninstall
    launchctl unload -w ~/Library/LaunchAgents/com.bpruss.thread-monitor.plist
    rm -f ~/Library/LaunchAgents/com.bpruss.thread-monitor.plist
    rm -rf ~/.thread-monitor

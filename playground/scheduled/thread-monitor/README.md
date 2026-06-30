# thread-monitor

Local cron job (every 5 min) that inventories active Claude Code + Codex threads,
flags the ones **waiting on you**, writes a snapshot to `~/.thread-monitor/status.txt`,
and fires a macOS banner when a thread newly needs attention. Reads only transcript
**tails** — never whole files — so a multi-GB session can't choke it.

## Install
    ./install.sh          # copies monitor.ts to ~/.thread-monitor and adds the crontab entry

## Use
    cat ~/.thread-monitor/status.txt    # current inventory, refreshed every 5 min
    bun ~/.thread-monitor/monitor.ts    # run once, now

## Tune
Edit the constants at the top of `monitor.ts` (`WORKING_MS`, `IDLE_MS`,
`COLLECT_WINDOW_MS`) and re-run `./install.sh` to push the change.

## Uninstall
    crontab -e            # delete the two "thread-monitor" lines
    rm -rf ~/.thread-monitor

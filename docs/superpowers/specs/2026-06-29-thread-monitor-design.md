# thread-monitor — design

**Date:** 2026-06-29
**Status:** approved (brainstorm) → ready for implementation plan
**Author:** Bernie + Claude

## Problem

Running many agent threads at once (Claude Code across several tmux sessions, plus
Codex) means constant babysitting: hunting across panes and windows to find which
thread is *waiting on you* versus still working. Time goes to *locating* threads,
not to the work. This is the workshop's Block 4 ("scheduled tasks") artifact: one
recurring local job that buys that time back.

## Goal

A local script, run by cron every 5 minutes, that:

1. **Inventories** every active agent thread (Claude Code + Codex).
2. **Classifies** each as `working` / `waiting-on-you` / `idle`.
3. **Notifies** (macOS banner) the moment a thread transitions *into* `waiting-on-you`.

Non-goals (YAGNI): no UI, no history/metrics, no remote/off-machine delivery, no
control of threads (it observes only), no tmux pane-content scraping.

## Where it lives

Self-contained, no repo, no deps beyond Bun:

```
~/.thread-monitor/
  monitor.ts        # the script (Bun, single file)
  status.txt        # full inventory, overwritten each run — `cat` anytime
  notified.json     # de-dupe state: session ids already bannered while waiting
  cron.log          # stdout/stderr from cron runs
```

A copy of `monitor.ts` and this spec are also committed to the workshop repo under
`playground/scheduled/` as the Block 4 artifact-of-record. The **running** copy is
`~/.thread-monitor/monitor.ts` (the repo copy is a reference/backup).

## Architecture

Four stages in one file, each a small pure-ish function, composed in `main()`:

```
collect()  → Thread[]        enumerate + read tails from both sources
classify() → Thread[]        attach status from tail + mtime
report()   → void            write status.txt; banner new `waiting-on-you`
            (main wires them; cron calls `bun monitor.ts`)
```

### 1. collect() → Thread[]

A `Thread` is:

```ts
type Status = 'working' | 'waiting-on-you' | 'idle';
interface Thread {
  id: string;        // short session id (first 8 chars), for display + de-dupe
  source: 'claude' | 'codex';
  label: string;     // repo/project name, human-readable
  file: string;      // transcript path
  mtimeMs: number;
  lastEventType: string | null;  // from the tail, for classify(); null if unparsable
  status: Status;    // filled by classify()
}
```

**Claude source:** walk `~/.claude/projects/<slug>/*.jsonl`. `label` = the slug
de-slugified to a readable repo name (slug is the cwd path with `/`→`-`; take the
last path segment). `id` = filename stem, first 8 chars.

**Codex source:** walk `~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-*.jsonl`. `label`
= best-effort project/cwd if present in the session header line, else the date.
`id` = the uuid in the filename, first 8 chars.

**Pre-filter by mtime before any read:** only files with mtime age <
`COLLECT_WINDOW_MS` (60 min) are candidates (a cheap `statSync`). Anything older is
assumed abandoned and dropped entirely — not read, not listed. The window is wider
than the `idle` threshold (30 min) on purpose, so recently-parked threads still show
in the inventory as `idle` before they age out.

**Tail read (the OOM-safety rule):** read only the **last 16 KB** of each candidate
(open + read from `size - 16384`), never the whole file. This is the exact lesson
from the `coach_scan` OOM bug (PR #10): a multi-GB transcript must never be slurped
whole. Parse only the complete JSON lines in that tail; `lastEventType` = `type` of
the last parseable conversation event. Unparsable tail → `lastEventType = null`.

Every layer is total: an unreadable dir/file/line is skipped, never thrown.

### 2. classify(threads) → Thread[]

Pure function of `mtimeMs` (vs `now`) and `lastEventType`. Thresholds are named
constants at the top of the file:

```ts
const WORKING_MS       = 60_000;       // < 1 min since last write = actively producing
const IDLE_MS          = 30 * 60_000;  // > 30 min = parked
const COLLECT_WINDOW_MS = 60 * 60_000; // collect() pre-filter; older = dropped entirely
```

Only files within `COLLECT_WINDOW_MS` reach `classify()` (older ones are already
dropped by `collect()`), so every classified thread falls into exactly one bucket:

| Status | Rule |
|--------|------|
| `working` | `now - mtimeMs < WORKING_MS` |
| `idle` | `now - mtimeMs > IDLE_MS` (but still within the 60-min collect window) |
| `waiting-on-you` | between `WORKING_MS` and `IDLE_MS` **and** the tail says the thread stopped and is awaiting input (see below). Otherwise treated as `working` (a long think, not a wait). |

**"Stopped and awaiting input" heuristic.** Claude: last conversation event is an
`assistant` turn-end with no tool_use block in flight (the next thing has to come
from the human). Codex: last `event_msg`/`response_item` is a completed turn, not a
pending tool/exec call. When the tail can't be parsed (`lastEventType === null`),
fall back to **mtime-only** bucketing: in-between age ⇒ `waiting-on-you` (fail
toward telling you, not toward silence). These rules are heuristic and live in one
labeled block so they are tunable.

### 3. report(threads) → void

**status.txt** — overwrite each run, sorted `waiting-on-you` first, then `working`,
then `idle`; one line per thread:

```
[waiting-on-you] aie-ai-native-workshop  · claude · idle 3m · 98ac7b04
[working]        aubuchon-etl            · codex  · live 0m · 019f1595
```

(`idle Nm` = minutes since last write; `live 0m` = writing now.)

**Banner on transition only.** `notified.json` is a JSON array of session ids
currently bannered. Each run:

- `nowWaiting` = ids with status `waiting-on-you`.
- `fresh` = `nowWaiting` minus the ids already in `notified.json`.
- If `fresh` is non-empty, fire **one** macOS banner summarizing them, e.g.
  `🧵 2 threads waiting — aie-ai-native-workshop, aubuchon-etl`, via
  `osascript -e 'display notification "…" with title "Thread Monitor"'`.
- Write `notified.json = nowWaiting` (ids that left `waiting` are dropped, so the
  *next* time they wait you get a fresh banner — one banner per wait, never a
  per-run repeat).

### 4. Scheduling (launchd LaunchAgent)

A per-user **launchd LaunchAgent**, not cron. A LaunchAgent runs inside the GUI
login session, so `osascript` banners actually appear — notifications fired from
cron run outside the session and get swallowed (the whole point of the tool is to
notify, so this matters).

`install.sh` writes `~/Library/LaunchAgents/com.bpruss.thread-monitor.plist` with an
absolute `bun` path (launchd has a minimal PATH) and reloads it (`launchctl unload`
then `load -w` — idempotent). `RunAtLoad` fires one run immediately; `StartInterval
300` repeats every 5 minutes. Output/errors land in `~/.thread-monitor/run.log` (no
silent failures).

## Error handling

- Every fs operation (`readdir`, `stat`, tail read, JSON parse) is wrapped: failure
  → skip that item, never throw. A bad transcript reduces coverage, never crashes
  the run.
- `notified.json` missing/corrupt → treat as empty array (you may get one extra
  banner; acceptable).
- `osascript` absent/failing → log to stderr (→ run.log), continue; `status.txt`
  is still written. The snapshot never depends on the banner.

## Testing (end-to-end, before the agent is loaded)

1. **Live dry run:** `bun ~/.thread-monitor/monitor.ts` against the real machine
   (currently ~7 active Claude sessions). Confirm `status.txt` lists real threads
   with plausible statuses.
2. **Real banner:** confirm at least one `osascript` banner actually appears on
   screen (force one if needed by temporarily lowering `WORKING_MS`), so the alert
   path is proven, not assumed.
3. **De-dupe:** run twice back-to-back; confirm the second run does **not** re-banner
   an already-waiting thread (it stays in `notified.json`).
4. **Big-file safety:** confirm the run completes with the 3.5 GB observer transcript
   present (it must be mtime-pre-filtered out or tail-read, never slurped).

Only after all four pass: install the crontab entry and verify one scheduled run
writes to `cron.log`.

## Open questions

None — thresholds, sources, alert channel, cadence, and location are all decided.
Heuristic thresholds (`WORKING_MS`, `IDLE_MS`) are tunable constants if 5 min of
real use suggests adjustment.

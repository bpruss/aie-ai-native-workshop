# thread-monitor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A local Bun script, run by cron every 5 minutes, that inventories active Claude Code + Codex threads, classifies each `working`/`waiting-on-you`/`idle`, writes a snapshot file, and fires a macOS banner when a thread newly needs attention.

**Architecture:** One self-contained Bun file built from small pure functions (classify, tail-analysis, formatting, notification-diff) plus thin IO wrappers (tail read, collectors, report). Pure functions take injected `now`/dirs so they test against fixtures with no real filesystem or `osascript`. Developed and tested in the repo at `playground/scheduled/thread-monitor/`, then an `install.sh` copies the single `monitor.ts` to `~/.thread-monitor/` and appends an idempotent crontab entry.

**Tech Stack:** Bun (TypeScript, run directly — no build), `bun:test`, `node:fs`/`node:path`/`node:os`, macOS `osascript`, cron.

## Global Constraints

- **Runtime:** Bun. Absolute interpreter path in cron: `/opt/homebrew/bin/bun` (verify with `command -v bun`).
- **Never read a whole transcript.** Always tail-read at most `TAIL_BYTES` (16384) — except Codex headers, which read at most `HEAD_BYTES` (8192) of the first line. This is the `coach_scan` OOM lesson (PR #10): a multi-GB JSONL must never be slurped.
- **Totality:** every fs/JSON operation is wrapped; failure skips that item and never throws. A bad file reduces coverage, never crashes the run.
- **Tunable constants** (top of `monitor.ts`): `WORKING_MS = 60_000`, `IDLE_MS = 1_800_000`, `COLLECT_WINDOW_MS = 3_600_000`, `TAIL_BYTES = 16384`, `HEAD_BYTES = 8192`.
- **Runtime state dir:** `~/.thread-monitor/` holds `monitor.ts` (running copy), `status.txt`, `notified.json`, `cron.log`. Paths are derived from `os.homedir()` so the same file works in-repo or installed.
- **Observe only:** the tool never controls threads.

---

### Task 1: Scaffold, types, constants, and `classifyStatus`

**Files:**
- Create: `playground/scheduled/thread-monitor/monitor.ts`
- Test: `playground/scheduled/thread-monitor/monitor.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `type Status = 'working' | 'waiting-on-you' | 'idle'`
  - `interface Thread { id: string; source: 'claude' | 'codex'; label: string; file: string; mtimeMs: number; lastEventType: string | null; awaitingInput: boolean; status: Status }`
  - `const WORKING_MS, IDLE_MS, COLLECT_WINDOW_MS, TAIL_BYTES, HEAD_BYTES: number`
  - `function classifyStatus(input: { mtimeMs: number; awaitingInput: boolean }, now: number): Status`

- [ ] **Step 1: Write the failing test**

```ts
// monitor.test.ts
import { test, expect } from 'bun:test';
import { classifyStatus, WORKING_MS, IDLE_MS } from './monitor.ts';

const NOW = 1_000_000_000_000;

test('classifyStatus: recent write is working regardless of awaitingInput', () => {
  expect(classifyStatus({ mtimeMs: NOW - 10_000, awaitingInput: true }, NOW)).toBe('working');
  expect(classifyStatus({ mtimeMs: NOW - 10_000, awaitingInput: false }, NOW)).toBe('working');
});

test('classifyStatus: very old write is idle', () => {
  expect(classifyStatus({ mtimeMs: NOW - (IDLE_MS + 60_000), awaitingInput: true }, NOW)).toBe('idle');
});

test('classifyStatus: in-between + awaitingInput is waiting-on-you', () => {
  const mid = NOW - (WORKING_MS + 120_000);
  expect(classifyStatus({ mtimeMs: mid, awaitingInput: true }, NOW)).toBe('waiting-on-you');
});

test('classifyStatus: in-between + not awaiting is working (a long think)', () => {
  const mid = NOW - (WORKING_MS + 120_000);
  expect(classifyStatus({ mtimeMs: mid, awaitingInput: false }, NOW)).toBe('working');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd playground/scheduled/thread-monitor && bun test monitor.test.ts`
Expected: FAIL — `classifyStatus` is not exported / module missing.

- [ ] **Step 3: Write minimal implementation**

```ts
// monitor.ts
export type Status = 'working' | 'waiting-on-you' | 'idle';

export interface Thread {
  id: string;
  source: 'claude' | 'codex';
  label: string;
  file: string;
  mtimeMs: number;
  lastEventType: string | null;
  awaitingInput: boolean;
  status: Status;
}

// Tunable thresholds (ms). See plan Global Constraints.
export const WORKING_MS = 60_000;          // < 1 min since last write = actively producing
export const IDLE_MS = 1_800_000;          // > 30 min = parked
export const COLLECT_WINDOW_MS = 3_600_000; // collect() pre-filter; older = dropped
export const TAIL_BYTES = 16384;
export const HEAD_BYTES = 8192;

// Pure: status is a function of write-age and whether the tail says the thread
// stopped and is awaiting input. Only threads within COLLECT_WINDOW_MS reach here.
export function classifyStatus(
  input: { mtimeMs: number; awaitingInput: boolean },
  now: number,
): Status {
  const age = now - input.mtimeMs;
  if (age < WORKING_MS) return 'working';
  if (age > IDLE_MS) return 'idle';
  return input.awaitingInput ? 'waiting-on-you' : 'working';
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd playground/scheduled/thread-monitor && bun test monitor.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add playground/scheduled/thread-monitor/monitor.ts playground/scheduled/thread-monitor/monitor.test.ts
git commit -m "feat(thread-monitor): types, constants, classifyStatus"
```

---

### Task 2: `analyzeTail` — derive status signal + cwd from a transcript tail

**Files:**
- Modify: `playground/scheduled/thread-monitor/monitor.ts`
- Test: `playground/scheduled/thread-monitor/monitor.test.ts`

**Interfaces:**
- Consumes: nothing from other tasks.
- Produces: `function analyzeTail(text: string, source: 'claude' | 'codex'): { lastEventType: string | null; awaitingInput: boolean; cwd: string | null }`
  - Parses only complete JSON lines (drops the first line, which a tail read may have cut mid-record, and any unparseable line).
  - **Claude:** `lastEventType` = `type` of the last line with `type` in `{user, assistant}` and not `isMeta`. `awaitingInput` = that last conversation line is an `assistant` whose `message.content` array contains a block with `type === 'text'`. `cwd` = the last seen `cwd` string field on any line.
  - **Codex:** `lastEventType` = `payload.type` of the last line with `type === 'event_msg'`. `awaitingInput` = that value is `'agent_message'`. `cwd` = `null` (Codex cwd comes from the header, Task 3).

- [ ] **Step 1: Write the failing test**

```ts
import { analyzeTail } from './monitor.ts';

test('analyzeTail claude: assistant text block => awaiting input, with cwd', () => {
  const text = [
    'PARTIAL-CUT-LINE-IGNORED',
    JSON.stringify({ type: 'user', isMeta: true, message: { content: 'ctx' }, cwd: '/Users/me/repos/foo' }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'done, your turn' }] }, cwd: '/Users/me/repos/foo' }),
  ].join('\n');
  const r = analyzeTail(text, 'claude');
  expect(r.lastEventType).toBe('assistant');
  expect(r.awaitingInput).toBe(true);
  expect(r.cwd).toBe('/Users/me/repos/foo');
});

test('analyzeTail claude: last convo is user/tool_result => working (not awaiting)', () => {
  const text = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result' }] } }),
    JSON.stringify({ type: 'mode', mode: 'x' }), // meta tail line ignored for convo
  ].join('\n');
  const r = analyzeTail(text, 'claude');
  expect(r.lastEventType).toBe('user');
  expect(r.awaitingInput).toBe(false);
});

test('analyzeTail codex: last event_msg agent_message => awaiting input', () => {
  const text = [
    JSON.stringify({ type: 'response_item', payload: { type: 'reasoning' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message' } }),
  ].join('\n');
  const r = analyzeTail(text, 'codex');
  expect(r.lastEventType).toBe('agent_message');
  expect(r.awaitingInput).toBe(true);
  expect(r.cwd).toBeNull();
});

test('analyzeTail: garbage is total (no throw)', () => {
  const r = analyzeTail('not json\n{also bad', 'claude');
  expect(r.lastEventType).toBeNull();
  expect(r.awaitingInput).toBe(false);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd playground/scheduled/thread-monitor && bun test monitor.test.ts`
Expected: FAIL — `analyzeTail` not exported.

- [ ] **Step 3: Write minimal implementation**

```ts
// append to monitor.ts
interface AnyLine {
  type?: string;
  isMeta?: boolean;
  cwd?: unknown;
  message?: { content?: unknown };
  payload?: { type?: unknown };
}

function parseLines(text: string): AnyLine[] {
  const raw = text.split('\n');
  const out: AnyLine[] = [];
  // Drop index 0: a tail read may have started mid-record.
  for (let i = 1; i < raw.length; i++) {
    const t = raw[i].trim();
    if (!t) continue;
    try {
      out.push(JSON.parse(t) as AnyLine);
    } catch {
      /* skip partial/garbage line */
    }
  }
  return out;
}

export function analyzeTail(
  text: string,
  source: 'claude' | 'codex',
): { lastEventType: string | null; awaitingInput: boolean; cwd: string | null } {
  const lines = parseLines(text);
  let cwd: string | null = null;
  for (const l of lines) if (typeof l.cwd === 'string') cwd = l.cwd;

  if (source === 'codex') {
    let last: AnyLine | null = null;
    for (const l of lines) if (l.type === 'event_msg') last = l;
    const pt = last && typeof last.payload?.type === 'string' ? (last.payload.type as string) : null;
    return { lastEventType: pt, awaitingInput: pt === 'agent_message', cwd: null };
  }

  // claude
  let last: AnyLine | null = null;
  for (const l of lines) {
    if ((l.type === 'user' || l.type === 'assistant') && l.isMeta !== true) last = l;
  }
  if (!last) return { lastEventType: null, awaitingInput: false, cwd };
  let awaiting = false;
  if (last.type === 'assistant' && Array.isArray(last.message?.content)) {
    awaiting = (last.message!.content as Array<{ type?: string }>).some((b) => b?.type === 'text');
  }
  return { lastEventType: last.type ?? null, awaitingInput: awaiting, cwd };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd playground/scheduled/thread-monitor && bun test monitor.test.ts`
Expected: PASS (all Task 1 + Task 2 tests).

- [ ] **Step 5: Commit**

```bash
git add playground/scheduled/thread-monitor/monitor.ts playground/scheduled/thread-monitor/monitor.test.ts
git commit -m "feat(thread-monitor): analyzeTail status + cwd extraction"
```

---

### Task 3: Tail/head IO + collectors over fixture dirs

**Files:**
- Modify: `playground/scheduled/thread-monitor/monitor.ts`
- Test: `playground/scheduled/thread-monitor/monitor.test.ts`

**Interfaces:**
- Consumes: `Thread`, `COLLECT_WINDOW_MS`, `TAIL_BYTES`, `HEAD_BYTES`, `analyzeTail`, `classifyStatus`.
- Produces:
  - `function readTail(file: string, maxBytes: number): string` — reads at most the last `maxBytes` of a file; `''` on error.
  - `function readHead(file: string, maxBytes: number): string` — reads at most the first `maxBytes`; `''` on error.
  - `function labelFromCwd(cwd: string | null, fallback: string): string` — `basename(cwd)` or `fallback`.
  - `function collectClaude(projectsDir: string, now: number): Thread[]`
  - `function collectCodex(sessionsDir: string, now: number): Thread[]`
  - Each collector: enumerates `*.jsonl`, pre-filters by `mtime` within `COLLECT_WINDOW_MS`, derives signal via tail (and Codex cwd via head), and returns fully-classified `Thread`s. Total: unreadable entries skipped.

- [ ] **Step 1: Write the failing test**

```ts
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { collectClaude, collectCodex, readTail, labelFromCwd } from './monitor.ts';

const NOW = 2_000_000_000_000;
const ageMs = (ms: number) => (NOW - ms) / 1000; // utimes wants seconds

test('readTail returns only the last maxBytes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tm-tail-'));
  const f = join(dir, 'big.txt');
  writeFileSync(f, 'X'.repeat(100) + 'TAILMARK');
  const out = readTail(f, 8);
  expect(out).toBe('TAILMARK');
});

test('labelFromCwd uses basename, else fallback', () => {
  expect(labelFromCwd('/Users/me/repos/aie-ai-native-workshop', 'fb')).toBe('aie-ai-native-workshop');
  expect(labelFromCwd(null, 'fb')).toBe('fb');
});

test('collectClaude classifies a recent waiting session and skips stale ones', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tm-claude-'));
  const proj = join(dir, '-Users-me-repos-foo');
  mkdirSync(proj, { recursive: true });
  // waiting: assistant text block, mtime 5 min ago
  const a = join(proj, 'aaaaaaaa-1111.jsonl');
  writeFileSync(a, [
    JSON.stringify({ type: 'user', message: { content: 'hi' }, cwd: '/Users/me/repos/foo' }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'your turn' }] }, cwd: '/Users/me/repos/foo' }),
  ].join('\n'));
  utimesSync(a, ageMs(NOW), ageMs(NOW - 5 * 60_000));
  // stale: 2 hours old -> dropped
  const b = join(proj, 'bbbbbbbb-2222.jsonl');
  writeFileSync(b, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text' }] } }));
  utimesSync(b, ageMs(NOW), ageMs(NOW - 120 * 60_000));

  const threads = collectClaude(dir, NOW);
  expect(threads.length).toBe(1);
  expect(threads[0].id).toBe('aaaaaaaa');
  expect(threads[0].label).toBe('foo');
  expect(threads[0].source).toBe('claude');
  expect(threads[0].status).toBe('waiting-on-you');
});

test('collectCodex reads cwd from session_meta header', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tm-codex-'));
  const day = join(dir, '2026', '06', '29');
  mkdirSync(day, { recursive: true });
  const f = join(day, 'rollout-2026-06-29T15-00-00-cccccccc-3333.jsonl');
  writeFileSync(f, [
    JSON.stringify({ type: 'session_meta', payload: { cwd: '/Users/me/repos/bar' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message' } }),
  ].join('\n'));
  utimesSync(f, ageMs(NOW), ageMs(NOW - 5 * 60_000));

  const threads = collectCodex(dir, NOW);
  expect(threads.length).toBe(1);
  expect(threads[0].source).toBe('codex');
  expect(threads[0].label).toBe('bar');
  expect(threads[0].status).toBe('waiting-on-you');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd playground/scheduled/thread-monitor && bun test monitor.test.ts`
Expected: FAIL — collectors / `readTail` / `labelFromCwd` not exported.

- [ ] **Step 3: Write minimal implementation**

```ts
// append to monitor.ts
import { readdirSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { join, basename } from 'node:path';

// Read at most the last maxBytes of a file. Never loads the whole file.
export function readTail(file: string, maxBytes: number): string {
  try {
    const size = statSync(file).size;
    const start = Math.max(0, size - maxBytes);
    const len = Math.min(size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    const fd = openSync(file, 'r');
    try {
      readSync(fd, buf, 0, len, start);
    } finally {
      closeSync(fd);
    }
    return buf.toString('utf8');
  } catch {
    return '';
  }
}

// Read at most the first maxBytes of a file (Codex header line).
export function readHead(file: string, maxBytes: number): string {
  try {
    const size = statSync(file).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    const fd = openSync(file, 'r');
    try {
      readSync(fd, buf, 0, len, 0);
    } finally {
      closeSync(fd);
    }
    return buf.toString('utf8');
  } catch {
    return '';
  }
}

export function labelFromCwd(cwd: string | null, fallback: string): string {
  return cwd ? basename(cwd) : fallback;
}

function shortId(stem: string): string {
  // Claude: '<uuid>'; Codex: 'rollout-<ts>-<uuid>'. Take first 8 hex of the uuid.
  const m = stem.match(/([0-9a-f]{8})(?:-[0-9a-f]{4})/i);
  return m ? m[1] : stem.slice(0, 8);
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
      d.isDirectory() ? safeReaddir(join(dir, d.name)) : d.isFile() && d.name.endsWith('.jsonl') ? [join(dir, d.name)] : [],
    );
  } catch {
    return [];
  }
}

function mtimeOrNull(file: string): number | null {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

export function collectClaude(projectsDir: string, now: number): Thread[] {
  const out: Thread[] = [];
  for (const file of safeReaddir(projectsDir)) {
    const mtimeMs = mtimeOrNull(file);
    if (mtimeMs === null || now - mtimeMs > COLLECT_WINDOW_MS) continue;
    const a = analyzeTail(readTail(file, TAIL_BYTES), 'claude');
    const stem = basename(file, '.jsonl');
    out.push({
      id: shortId(stem),
      source: 'claude',
      label: labelFromCwd(a.cwd, basename(projectsDir)),
      file,
      mtimeMs,
      lastEventType: a.lastEventType,
      awaitingInput: a.awaitingInput,
      status: classifyStatus({ mtimeMs, awaitingInput: a.awaitingInput }, now),
    });
  }
  return out;
}

export function collectCodex(sessionsDir: string, now: number): Thread[] {
  const out: Thread[] = [];
  for (const file of safeReaddir(sessionsDir)) {
    const mtimeMs = mtimeOrNull(file);
    if (mtimeMs === null || now - mtimeMs > COLLECT_WINDOW_MS) continue;
    const a = analyzeTail(readTail(file, TAIL_BYTES), 'codex');
    let cwd: string | null = null;
    try {
      const head = JSON.parse(readHead(file, HEAD_BYTES).split('\n')[0]) as { payload?: { cwd?: unknown } };
      if (typeof head.payload?.cwd === 'string') cwd = head.payload.cwd;
    } catch {
      /* no header cwd */
    }
    const stem = basename(file, '.jsonl');
    out.push({
      id: shortId(stem),
      source: 'codex',
      label: labelFromCwd(cwd, 'codex'),
      file,
      mtimeMs,
      lastEventType: a.lastEventType,
      awaitingInput: a.awaitingInput,
      status: classifyStatus({ mtimeMs, awaitingInput: a.awaitingInput }, now),
    });
  }
  return out;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd playground/scheduled/thread-monitor && bun test monitor.test.ts`
Expected: PASS (all prior + 4 new).

- [ ] **Step 5: Commit**

```bash
git add playground/scheduled/thread-monitor/monitor.ts playground/scheduled/thread-monitor/monitor.test.ts
git commit -m "feat(thread-monitor): tail/head IO + claude/codex collectors"
```

---

### Task 4: Render the inventory (`formatLine` + `renderStatus`)

**Files:**
- Modify: `playground/scheduled/thread-monitor/monitor.ts`
- Test: `playground/scheduled/thread-monitor/monitor.test.ts`

**Interfaces:**
- Consumes: `Thread`, `Status`.
- Produces:
  - `function formatLine(t: Thread, now: number): string` — `"[waiting-on-you] aie-ai-native-workshop  · claude · idle 3m · 98ac7b04"`. Age word: `live 0m` if `working`, else `idle Nm` where `N = round((now-mtime)/60000)`.
  - `function renderStatus(threads: Thread[], now: number): string` — sorts `waiting-on-you` → `working` → `idle`, then by label; joins `formatLine` with `\n`; returns a one-line note if empty.

- [ ] **Step 1: Write the failing test**

```ts
import { formatLine, renderStatus, type Thread } from './monitor.ts';

const NOW = 3_000_000_000_000;
function mk(p: Partial<Thread>): Thread {
  return { id: 'id123456', source: 'claude', label: 'repo', file: 'f', mtimeMs: NOW, lastEventType: null, awaitingInput: false, status: 'working', ...p };
}

test('formatLine shows status, label, source, age, id', () => {
  const t = mk({ status: 'waiting-on-you', label: 'foo', source: 'claude', mtimeMs: NOW - 180_000, id: 'aaaaaaaa' });
  const line = formatLine(t, NOW);
  expect(line).toContain('[waiting-on-you]');
  expect(line).toContain('foo');
  expect(line).toContain('claude');
  expect(line).toContain('idle 3m');
  expect(line).toContain('aaaaaaaa');
});

test('renderStatus sorts waiting first then working then idle', () => {
  const out = renderStatus([
    mk({ status: 'idle', label: 'c' }),
    mk({ status: 'working', label: 'b' }),
    mk({ status: 'waiting-on-you', label: 'a' }),
  ], NOW);
  const order = out.split('\n').map((l) => l.match(/\] (\w)/)?.[1]);
  expect(order).toEqual(['a', 'b', 'c']);
});

test('renderStatus empty case', () => {
  expect(renderStatus([], NOW)).toContain('no active threads');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd playground/scheduled/thread-monitor && bun test monitor.test.ts`
Expected: FAIL — `formatLine`/`renderStatus` not exported.

- [ ] **Step 3: Write minimal implementation**

```ts
// append to monitor.ts
const RANK: Record<Status, number> = { 'waiting-on-you': 0, working: 1, idle: 2 };

export function formatLine(t: Thread, now: number): string {
  const mins = Math.round((now - t.mtimeMs) / 60_000);
  const age = t.status === 'working' ? 'live 0m' : `idle ${mins}m`;
  const status = `[${t.status}]`.padEnd(17);
  const label = t.label.padEnd(24);
  return `${status} ${label} · ${t.source.padEnd(6)} · ${age} · ${t.id}`;
}

export function renderStatus(threads: Thread[], now: number): string {
  if (threads.length === 0) return '(no active threads)';
  const sorted = [...threads].sort((a, b) => RANK[a.status] - RANK[b.status] || a.label.localeCompare(b.label));
  return sorted.map((t) => formatLine(t, now)).join('\n');
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd playground/scheduled/thread-monitor && bun test monitor.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add playground/scheduled/thread-monitor/monitor.ts playground/scheduled/thread-monitor/monitor.test.ts
git commit -m "feat(thread-monitor): inventory rendering"
```

---

### Task 5: Notification diff + `report` (injected notifier, temp state dir)

**Files:**
- Modify: `playground/scheduled/thread-monitor/monitor.ts`
- Test: `playground/scheduled/thread-monitor/monitor.test.ts`

**Interfaces:**
- Consumes: `Thread`, `renderStatus`.
- Produces:
  - `function diffNotifications(nowWaitingIds: string[], prevNotified: string[]): { fresh: string[]; next: string[] }` — `fresh` = waiting ids not in `prevNotified`; `next` = the current waiting ids (to persist).
  - `function report(threads: Thread[], opts: { stateDir: string; now: number; notify: (msg: string) => void }): { fresh: string[]; statusPath: string }` — writes `status.txt`, reads/writes `notified.json` in `stateDir`, calls `notify` once with a summary if `fresh` is non-empty.

- [ ] **Step 1: Write the failing test**

```ts
import { readFileSync as rfs, mkdtempSync as mkd } from 'node:fs';
import { join as j } from 'node:path';
import { tmpdir as tmp } from 'node:os';
import { diffNotifications, report } from './monitor.ts';

test('diffNotifications returns only newly-waiting ids', () => {
  const r = diffNotifications(['a', 'b'], ['a']);
  expect(r.fresh).toEqual(['b']);
  expect(r.next).toEqual(['a', 'b']);
});

test('report writes status.txt and notifies once for fresh waiters; second run is silent', () => {
  const stateDir = mkd(j(tmp(), 'tm-state-'));
  const NOW = 4_000_000_000_000;
  const waiting = {
    id: 'aaaaaaaa', source: 'claude' as const, label: 'foo', file: 'f',
    mtimeMs: NOW - 180_000, lastEventType: 'assistant', awaitingInput: true, status: 'waiting-on-you' as const,
  };
  const msgs1: string[] = [];
  const r1 = report([waiting], { stateDir, now: NOW, notify: (m) => msgs1.push(m) });
  expect(rfs(r1.statusPath, 'utf8')).toContain('foo');
  expect(msgs1.length).toBe(1);
  expect(msgs1[0]).toContain('foo');

  // second run, same waiter still waiting -> no new banner
  const msgs2: string[] = [];
  report([waiting], { stateDir, now: NOW + 1000, notify: (m) => msgs2.push(m) });
  expect(msgs2.length).toBe(0);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd playground/scheduled/thread-monitor && bun test monitor.test.ts`
Expected: FAIL — `diffNotifications`/`report` not exported.

- [ ] **Step 3: Write minimal implementation**

```ts
// append to monitor.ts
import { readFileSync, writeFileSync } from 'node:fs';

export function diffNotifications(
  nowWaitingIds: string[],
  prevNotified: string[],
): { fresh: string[]; next: string[] } {
  const prev = new Set(prevNotified);
  return { fresh: nowWaitingIds.filter((id) => !prev.has(id)), next: nowWaitingIds };
}

function readNotified(path: string): string[] {
  try {
    const v = JSON.parse(readFileSync(path, 'utf8'));
    return Array.isArray(v) ? (v as string[]) : [];
  } catch {
    return [];
  }
}

export function report(
  threads: Thread[],
  opts: { stateDir: string; now: number; notify: (msg: string) => void },
): { fresh: string[]; statusPath: string } {
  const { stateDir, now, notify } = opts;
  const statusPath = join(stateDir, 'status.txt');
  const notifiedPath = join(stateDir, 'notified.json');

  writeFileSync(statusPath, renderStatus(threads, now) + '\n');

  const waiting = threads.filter((t) => t.status === 'waiting-on-you');
  const { fresh, next } = diffNotifications(waiting.map((t) => t.id), readNotified(notifiedPath));
  writeFileSync(notifiedPath, JSON.stringify(next));

  if (fresh.length > 0) {
    const labels = waiting.filter((t) => fresh.includes(t.id)).map((t) => t.label);
    notify(`🧵 ${fresh.length} thread${fresh.length > 1 ? 's' : ''} waiting — ${labels.join(', ')}`);
  }
  return { fresh, statusPath };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd playground/scheduled/thread-monitor && bun test monitor.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add playground/scheduled/thread-monitor/monitor.ts playground/scheduled/thread-monitor/monitor.test.ts
git commit -m "feat(thread-monitor): notification diff + report writer"
```

---

### Task 6: `main()` wiring + macOS notifier + live dry run

**Files:**
- Modify: `playground/scheduled/thread-monitor/monitor.ts`

**Interfaces:**
- Consumes: `collectClaude`, `collectCodex`, `report`.
- Produces:
  - `function macNotify(msg: string): void` — fires an `osascript` banner; logs to stderr and continues on failure (never throws).
  - `function main(): void` — resolves real paths from `os.homedir()`, ensures the state dir exists, collects both sources, calls `report` with `macNotify`, prints a one-line summary to stdout. Runs only when the file is executed directly (`if (import.meta.main) main()`), so tests importing the module never trigger it.

- [ ] **Step 1: Add the wiring (no new unit test — this is the IO entrypoint, covered by the live run below)**

```ts
// append to monitor.ts
import { homedir } from 'node:os';
import { mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

export function macNotify(msg: string): void {
  try {
    execFileSync('osascript', ['-e', `display notification ${JSON.stringify(msg)} with title "Thread Monitor"`]);
  } catch (e) {
    console.error('thread-monitor: notify failed:', (e as Error).message);
  }
}

export function main(): void {
  const home = homedir();
  const stateDir = join(home, '.thread-monitor');
  mkdirSync(stateDir, { recursive: true });
  const now = Date.now();
  const threads = [
    ...collectClaude(join(home, '.claude', 'projects'), now),
    ...collectCodex(join(home, '.codex', 'sessions'), now),
  ];
  const { fresh, statusPath } = report(threads, { stateDir, now, notify: macNotify });
  const waiting = threads.filter((t) => t.status === 'waiting-on-you').length;
  console.log(`thread-monitor: ${threads.length} active · ${waiting} waiting · ${fresh.length} new banner(s) · ${statusPath}`);
}

if (import.meta.main) main();
```

- [ ] **Step 2: Run the full unit suite (must still pass — importing must not run main)**

Run: `cd playground/scheduled/thread-monitor && bun test monitor.test.ts`
Expected: PASS, with no banner appearing and no `~/.thread-monitor` write during tests.

- [ ] **Step 3: Live dry run against the real machine**

Run: `bun playground/scheduled/thread-monitor/monitor.ts`
Expected: a summary line like `thread-monitor: N active · M waiting · K new banner(s) · /Users/bpruss/.thread-monitor/status.txt`, and `~/.thread-monitor/status.txt` exists.
Then: `cat ~/.thread-monitor/status.txt` — verify it lists real current threads with plausible statuses (the workshop repo session should appear as `working`).

- [ ] **Step 4: Prove the banner path end-to-end**

Run: `bun playground/scheduled/thread-monitor/monitor.ts` a second time. If any thread is `waiting-on-you` and newly so, confirm a macOS banner appears. If nothing is waiting, force one once: `WORKING_MS` is a constant, so instead delete the de-dupe file and re-run with a tiny env-free trick — temporarily edit `IDLE_MS`/`WORKING_MS`? No: simplest, run `osascript -e 'display notification "thread-monitor test" with title "Thread Monitor"'` directly to confirm banners are permitted, then `rm -f ~/.thread-monitor/notified.json` so the next real waiter banners cleanly.
Expected: a visible macOS banner.

- [ ] **Step 5: Big-file safety check**

Run: `ls -la ~/.claude/projects/-Users-bpruss--claude-mem-observer-sessions/*.jsonl | sort -k5 -n | tail -1` to confirm the multi-GB file is present, then re-run `bun playground/scheduled/thread-monitor/monitor.ts` and confirm it completes in well under a second (tail-read, never slurped). 
Expected: fast completion, no memory spike, summary printed.

- [ ] **Step 6: Commit**

```bash
git add playground/scheduled/thread-monitor/monitor.ts
git commit -m "feat(thread-monitor): main() wiring + macOS notifier"
```

---

### Task 7: Installer (idempotent crontab) + README + install verification

**Files:**
- Create: `playground/scheduled/thread-monitor/install.sh`
- Create: `playground/scheduled/thread-monitor/README.md`

**Interfaces:**
- Consumes: the built `monitor.ts`.
- Produces: `install.sh` that (a) creates `~/.thread-monitor/`, (b) copies `monitor.ts` there, (c) appends a marked crontab block only if absent.

- [ ] **Step 1: Write the installer**

```sh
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
```

- [ ] **Step 2: Write the README**

```markdown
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
```

- [ ] **Step 3: Run the installer and verify scheduling**

Run: `chmod +x playground/scheduled/thread-monitor/install.sh && playground/scheduled/thread-monitor/install.sh`
Expected: prints "scheduled every 5 minutes" (first run); `~/.thread-monitor/monitor.ts` exists.
Then: `crontab -l | grep thread-monitor` — shows the marker + `*/5` line.
Then: run installer again — expected "already present, leaving it." (idempotent; no duplicate line).

- [ ] **Step 4: Verify a real scheduled run writes the log**

Run: wait for the next 5-minute boundary (or temporarily add a `* * * * *` test line), then `cat ~/.thread-monitor/cron.log`.
Expected: a summary line from the cron-invoked run. Remove any temporary 1-minute test line afterward.

- [ ] **Step 5: Commit**

```bash
git add playground/scheduled/thread-monitor/install.sh playground/scheduled/thread-monitor/README.md
git commit -m "feat(thread-monitor): idempotent installer + README"
```

---

## Self-Review

**Spec coverage:**
- Inventory of Claude + Codex threads → Task 3 collectors + Task 4 render. ✓
- Classify working/waiting/idle → Task 1 `classifyStatus` + Task 2 `analyzeTail`. ✓
- Snapshot `status.txt` → Task 5 `report`. ✓
- Banner on transition only (`notified.json` de-dupe) → Task 5 `diffNotifications`/`report`; Task 6 `macNotify`. ✓
- Tail-read OOM safety → Task 3 `readTail`/`readHead`; Task 6 Step 5 verifies against the 3.5 GB file. ✓
- Cron `*/5`, idempotent, logs to `cron.log` → Task 7 `install.sh`. ✓
- `~/.thread-monitor/` layout, repo copy as artifact → built in `playground/scheduled/thread-monitor/`, installed by Task 7. ✓
- Tunable constants → Task 1; documented in README (Task 7). ✓
- Totality (never throws) → wrapped IO in Tasks 2, 3, 5, 6; `analyzeTail` garbage test (Task 2). ✓
- Testing gates (live inventory, real banner, de-dupe, big-file) → Task 6 Steps 3–5, Task 5 de-dupe test. ✓

**Placeholder scan:** No TBD/TODO; every code step has complete code; commands have expected output. ✓

**Type consistency:** `Thread`/`Status` defined Task 1, used unchanged in Tasks 3–6. `classifyStatus({mtimeMs, awaitingInput}, now)`, `analyzeTail(text, source) → {lastEventType, awaitingInput, cwd}`, `report(threads, {stateDir, now, notify}) → {fresh, statusPath}`, `diffNotifications(ids, prev) → {fresh, next}` — signatures match across consumer tasks. ✓

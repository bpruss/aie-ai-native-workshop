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

interface AnyLine {
  type?: string;
  isMeta?: boolean;
  cwd?: unknown;
  message?: { content?: unknown };
  payload?: { type?: unknown };
}

// `cut` = the read began mid-file (a tail that may have sliced through a record),
// so the first line is partial and must be dropped. When the whole file fit in the
// read (cut=false), line 0 is a complete, legitimate record — keep it, or short and
// new sessions (one line) lose their only event.
function parseLines(text: string, cut: boolean): AnyLine[] {
  const raw = text.split('\n');
  const out: AnyLine[] = [];
  for (let i = cut ? 1 : 0; i < raw.length; i++) {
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
  cut: boolean,
): { lastEventType: string | null; awaitingInput: boolean; cwd: string | null } {
  const lines = parseLines(text, cut);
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
    const blocks = last.message!.content as Array<{ type?: string }>;
    // Awaiting input = it spoke (a text block) AND has no tool call still in flight.
    // A narrate-then-act turn (text + tool_use, tail cut before the tool_result) is
    // still working, not your turn.
    awaiting = blocks.some((b) => b?.type === 'text') && !blocks.some((b) => b?.type === 'tool_use');
  }
  return { lastEventType: last.type ?? null, awaitingInput: awaiting, cwd };
}

import { readdirSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { join, basename } from 'node:path';

// Read at most the last maxBytes of a file. Never loads the whole file. Returns
// `cut` = whether the read started mid-file (so the first line may be partial).
export function readTail(file: string, maxBytes: number): { text: string; cut: boolean } {
  try {
    const size = statSync(file).size;
    const start = Math.max(0, size - maxBytes);
    const len = Math.min(size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    const fd = openSync(file, 'r');
    let n = 0;
    try {
      // readSync may short-read; only decode the bytes actually read so trailing
      // uninitialized buffer memory never leaks into the result.
      n = readSync(fd, buf, 0, len, start);
    } finally {
      closeSync(fd);
    }
    return { text: buf.subarray(0, n).toString('utf8'), cut: start > 0 };
  } catch {
    return { text: '', cut: false };
  }
}

// Read at most the first maxBytes of a file (Codex header line).
export function readHead(file: string, maxBytes: number): string {
  try {
    const size = statSync(file).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    const fd = openSync(file, 'r');
    let n = 0;
    try {
      n = readSync(fd, buf, 0, len, 0);
    } finally {
      closeSync(fd);
    }
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return '';
  }
}

export function labelFromCwd(cwd: string | null, fallback: string): string {
  return cwd ? basename(cwd) : fallback;
}

// Extract the cwd from a Codex session_meta header. The first line carries a large
// `base_instructions` blob and is usually longer than HEAD_BYTES, so a clean
// JSON.parse of the (truncated) line fails — but `cwd` appears early in the line,
// before the blob, so a regex over the head bytes still finds it.
export function parseCodexCwd(head: string): string | null {
  try {
    const obj = JSON.parse(head.split('\n')[0]) as { payload?: { cwd?: unknown } };
    if (typeof obj.payload?.cwd === 'string') return obj.payload.cwd;
  } catch {
    /* header line longer than HEAD_BYTES — fall through to regex */
  }
  const m = head.match(/"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  return m ? (JSON.parse(`"${m[1]}"`) as string) : null;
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
    const { text, cut } = readTail(file, TAIL_BYTES);
    const a = analyzeTail(text, 'claude', cut);
    // Null-tail fallback: an unparsable/empty tail at in-between age should fail
    // toward telling you (waiting-on-you), not toward silence.
    const awaitingInput = a.lastEventType === null ? true : a.awaitingInput;
    const stem = basename(file, '.jsonl');
    out.push({
      id: shortId(stem),
      source: 'claude',
      label: labelFromCwd(a.cwd, basename(projectsDir)),
      file,
      mtimeMs,
      lastEventType: a.lastEventType,
      awaitingInput,
      status: classifyStatus({ mtimeMs, awaitingInput }, now),
    });
  }
  return out;
}

export function collectCodex(sessionsDir: string, now: number): Thread[] {
  const out: Thread[] = [];
  for (const file of safeReaddir(sessionsDir)) {
    const mtimeMs = mtimeOrNull(file);
    if (mtimeMs === null || now - mtimeMs > COLLECT_WINDOW_MS) continue;
    const { text, cut } = readTail(file, TAIL_BYTES);
    const a = analyzeTail(text, 'codex', cut);
    const awaitingInput = a.lastEventType === null ? true : a.awaitingInput;
    const cwd = parseCodexCwd(readHead(file, HEAD_BYTES));
    const stem = basename(file, '.jsonl');
    out.push({
      id: shortId(stem),
      source: 'codex',
      label: labelFromCwd(cwd, 'codex'),
      file,
      mtimeMs,
      lastEventType: a.lastEventType,
      awaitingInput,
      status: classifyStatus({ mtimeMs, awaitingInput }, now),
    });
  }
  return out;
}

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

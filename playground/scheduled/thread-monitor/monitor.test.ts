// monitor.test.ts
import { test, expect } from 'bun:test';
import { classifyStatus, WORKING_MS, IDLE_MS } from './monitor.ts';
import { analyzeTail } from './monitor.ts';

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

test('analyzeTail claude: assistant text block => awaiting input, with cwd', () => {
  const text = [
    'PARTIAL-CUT-LINE-IGNORED',
    JSON.stringify({ type: 'user', isMeta: true, message: { content: 'ctx' }, cwd: '/Users/me/repos/foo' }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'done, your turn' }] }, cwd: '/Users/me/repos/foo' }),
  ].join('\n');
  const r = analyzeTail(text, 'claude', true); // cut: first line is a partial tail slice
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
  const r = analyzeTail(text, 'claude', false);
  expect(r.lastEventType).toBe('user');
  expect(r.awaitingInput).toBe(false);
});

test('analyzeTail codex: last event_msg agent_message => awaiting input', () => {
  const text = [
    JSON.stringify({ type: 'response_item', payload: { type: 'reasoning' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message' } }),
  ].join('\n');
  const r = analyzeTail(text, 'codex', false);
  expect(r.lastEventType).toBe('agent_message');
  expect(r.awaitingInput).toBe(true);
  expect(r.cwd).toBeNull();
});

test('analyzeTail: garbage is total (no throw)', () => {
  const r = analyzeTail('not json\n{also bad', 'claude', false);
  expect(r.lastEventType).toBeNull();
  expect(r.awaitingInput).toBe(false);
});

test('analyzeTail claude: single complete line is kept when not cut (short session)', () => {
  const line = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } });
  // cut=false: whole file fit in the read, so line 0 is a real record
  expect(analyzeTail(line, 'claude', false).awaitingInput).toBe(true);
  expect(analyzeTail(line, 'claude', false).lastEventType).toBe('assistant');
  // cut=true: line 0 is a partial slice and is dropped
  expect(analyzeTail(line, 'claude', true).lastEventType).toBeNull();
});

test('analyzeTail claude: assistant with text AND tool_use in flight is NOT awaiting', () => {
  const both = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text' }, { type: 'tool_use', name: 'Bash' }] } });
  expect(analyzeTail(both, 'claude', false).awaitingInput).toBe(false);
  const only = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } });
  expect(analyzeTail(only, 'claude', false).awaitingInput).toBe(false);
});

test('analyzeTail codex: last event_msg wins (agent_message then token_count => not awaiting)', () => {
  const text = [
    JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'token_count' } }),
  ].join('\n');
  const r = analyzeTail(text, 'codex', false);
  expect(r.lastEventType).toBe('token_count');
  expect(r.awaitingInput).toBe(false);
});

import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { collectClaude, collectCodex, readTail, labelFromCwd } from './monitor.ts';

const NOW2 = 2_000_000_000_000;
// utimes wants an absolute timestamp in seconds since the epoch.
const ageMs = (ms: number) => ms / 1000;

test('readTail returns only the last maxBytes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tm-tail-'));
  const f = join(dir, 'big.txt');
  writeFileSync(f, 'X'.repeat(100) + 'TAILMARK');
  const out = readTail(f, 8);
  expect(out.text).toBe('TAILMARK');
  expect(out.cut).toBe(true); // file is 108 bytes, read only the last 8 => started mid-file
});

test('readTail of a small file reads it whole and reports cut=false', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tm-tail2-'));
  const f = join(dir, 'small.txt');
  writeFileSync(f, 'tiny');
  const out = readTail(f, 8);
  expect(out.text).toBe('tiny');
  expect(out.cut).toBe(false);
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
  utimesSync(a, ageMs(NOW2), ageMs(NOW2 - 5 * 60_000));
  // stale: 2 hours old -> dropped
  const b = join(proj, 'bbbbbbbb-2222.jsonl');
  writeFileSync(b, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text' }] } }));
  utimesSync(b, ageMs(NOW2), ageMs(NOW2 - 120 * 60_000));

  const threads = collectClaude(dir, NOW2);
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
  utimesSync(f, ageMs(NOW2), ageMs(NOW2 - 5 * 60_000));

  const threads = collectCodex(dir, NOW2);
  expect(threads.length).toBe(1);
  expect(threads[0].source).toBe('codex');
  expect(threads[0].label).toBe('bar');
  expect(threads[0].status).toBe('waiting-on-you');
});

test('collectClaude: unparsable tail at in-between age fails toward waiting-on-you', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tm-claude-null-'));
  const proj = join(dir, '-Users-me-repos-baz');
  mkdirSync(proj, { recursive: true });
  const f = join(proj, 'dddddddd-4444.jsonl');
  writeFileSync(f, 'this is not json at all'); // tail yields lastEventType null
  utimesSync(f, ageMs(NOW2), ageMs(NOW2 - 5 * 60_000)); // in-between
  const threads = collectClaude(dir, NOW2);
  expect(threads.length).toBe(1);
  expect(threads[0].lastEventType).toBeNull();
  expect(threads[0].status).toBe('waiting-on-you');
});

test('collectClaude: no cwd in transcript falls back to projectsDir basename', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tm-claude-nocwd-'));
  const proj = join(dir, '-Users-me-repos-qux');
  mkdirSync(proj, { recursive: true });
  const f = join(proj, 'eeeeeeee-5555.jsonl');
  writeFileSync(f, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text' }] } })); // no cwd field
  utimesSync(f, ageMs(NOW2), ageMs(NOW2 - 5 * 60_000));
  const threads = collectClaude(dir, NOW2);
  expect(threads.length).toBe(1);
  expect(threads[0].label).toBe(basename(dir)); // documented fallback: top projectsDir basename
});

import { parseCodexCwd } from './monitor.ts';

test('parseCodexCwd: clean header line parses via JSON', () => {
  const head = JSON.stringify({ type: 'session_meta', payload: { cwd: '/Users/me/repos/bar' } });
  expect(parseCodexCwd(head)).toBe('/Users/me/repos/bar');
});

test('parseCodexCwd: truncated header (huge base_instructions) still yields cwd via regex', () => {
  // cwd appears early; the line is then cut mid-base_instructions (no closing brace).
  const truncated =
    '{"type":"session_meta","payload":{"cwd":"/Users/me/repos/baz","base_instructions":{"text":"' +
    'You are Codex...'.repeat(50); // no closing -> JSON.parse fails
  expect(parseCodexCwd(truncated)).toBe('/Users/me/repos/baz');
});

test('parseCodexCwd: no cwd anywhere => null', () => {
  expect(parseCodexCwd('{"type":"event_msg","payload":{"type":"x"}}')).toBeNull();
});

import { formatLine, renderStatus, type Thread } from './monitor.ts';

const NOW3 = 3_000_000_000_000;
function mk(p: Partial<Thread>): Thread {
  return { id: 'id123456', source: 'claude', label: 'repo', file: 'f', mtimeMs: NOW3, lastEventType: null, awaitingInput: false, status: 'working', ...p };
}

test('formatLine shows status, label, source, age, id', () => {
  const t = mk({ status: 'waiting-on-you', label: 'foo', source: 'claude', mtimeMs: NOW3 - 180_000, id: 'aaaaaaaa' });
  const line = formatLine(t, NOW3);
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
  ], NOW3);
  const order = out.split('\n').map((l) => l.match(/\]\s+(\w)/)?.[1]);
  expect(order).toEqual(['a', 'b', 'c']);
});

test('formatLine: a working thread with real age still shows live 0m, not idle', () => {
  const t = mk({ status: 'working', label: 'foo', mtimeMs: NOW3 - 45_000, id: 'bbbbbbbb' });
  const line = formatLine(t, NOW3);
  expect(line).toContain('live 0m');
  expect(line).not.toContain('idle');
});

test('renderStatus: same-status threads sort alphabetically by label', () => {
  const out = renderStatus([
    mk({ status: 'working', label: 'zebra' }),
    mk({ status: 'working', label: 'apple' }),
  ], NOW3);
  const labels = out.split('\n').map((l) => l.match(/·\s*(\w+)\s*·/)?.[1] ?? l.split('·')[0].trim().split(/\s+/).pop());
  // simplest robust check: apple's line comes before zebra's
  expect(out.indexOf('apple')).toBeLessThan(out.indexOf('zebra'));
});

test('renderStatus empty case', () => {
  expect(renderStatus([], NOW3)).toContain('no active threads');
});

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

test('report re-arms: a thread that leaves waiting then waits again re-notifies', () => {
  const stateDir = mkd(j(tmp(), 'tm-rearm-'));
  const NOW = 5_000_000_000_000;
  const base = { id: 'aaaaaaaa', source: 'claude' as const, label: 'foo', file: 'f', lastEventType: 'assistant', awaitingInput: true };
  const waiting: Thread = { ...base, mtimeMs: NOW - 180_000, status: 'waiting-on-you' };
  const working: Thread = { ...base, mtimeMs: NOW, awaitingInput: false, status: 'working' };

  // run 1: waiting -> one banner
  const m1: string[] = [];
  report([waiting], { stateDir, now: NOW, notify: (m) => m1.push(m) });
  expect(m1.length).toBe(1);

  // run 2: now working -> no banner, and the id must be cleared from notified.json
  const m2: string[] = [];
  report([working], { stateDir, now: NOW + 1000, notify: (m) => m2.push(m) });
  expect(m2.length).toBe(0);
  expect(rfs(j(stateDir, 'notified.json'), 'utf8')).not.toContain('aaaaaaaa');

  // run 3: waiting again -> re-notify
  const m3: string[] = [];
  report([waiting], { stateDir, now: NOW + 2000, notify: (m) => m3.push(m) });
  expect(m3.length).toBe(1);
});

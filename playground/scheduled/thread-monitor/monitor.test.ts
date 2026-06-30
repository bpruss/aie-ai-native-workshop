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

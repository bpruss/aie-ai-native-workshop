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

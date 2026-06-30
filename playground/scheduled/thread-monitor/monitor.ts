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

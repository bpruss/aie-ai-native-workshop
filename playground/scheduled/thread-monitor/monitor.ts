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

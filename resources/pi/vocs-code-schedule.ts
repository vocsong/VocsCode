import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const actions = ['add', 'list', 'remove', 'pause', 'resume'] as const;
type ToolParams = { action: typeof actions[number]; id?: string; name?: string; prompt?: string;
  every?: string; at?: string; in?: string };
const result = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {} });

// Only the Pi API surface used here; no Pi SDK or schema package is needed at runtime.
interface Pi {
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    promptSnippet: string;
    promptGuidelines: string[];
    parameters: object;
    execute(id: string, params: ToolParams): ReturnType<typeof result>;
  }): void;
  registerCommand(name: string, command: {
    description: string;
    handler(args: string, ctx: { ui: { notify(text: string, type: 'info'): void } }): Promise<void>;
  }): void;
  sendUserMessage(prompt: string, options: { deliverAs: 'followUp' }): void;
  appendEntry(type: 'schedule-fire', data: { id: string; at: number }): void;
  on(event: 'session_start' | 'session_shutdown', handler: () => void): void;
}

type Kind = 'every' | 'daily' | 'once';
type Routine = {
  id: string;
  name: string;
  prompt: string;
  kind: Kind;
  spec: string;
  createdAt: number;
  nextRunAt: number;
  lastRunAt?: number;
  runs: number;
  paused: boolean;
};
type Store = { version: 1; nextId: number; routines: Routine[] };

const idPattern = /^s[1-9]\d{0,3}$/;
const durationPattern = /^(\d+)(s|m|h)$/;
const dailyPattern = /^([01]\d|2[0-3]):[0-5]\d$/;
const minute = 60_000;
const hour = 60 * minute;
const maxTimestamp = 8_640_000_000_000_000;
const maxRoutines = 20;
const maxId = 9999;
const maxTimerDelay = 2_147_483_647;

function skillPath() {
  const bundled = fileURLToPath(new URL('./skills/schedule/SKILL.md', import.meta.url));
  return existsSync(bundled) ? bundled : fileURLToPath(new URL('../skills/schedule/SKILL.md', import.meta.url));
}

function duration(spec: string) {
  const match = durationPattern.exec(spec);
  if (!match) return NaN;
  return Number(match[1]) * (match[2] === 'h' ? hour : match[2] === 'm' ? minute : 1000);
}

function nextFrom(kind: Kind, spec: string, now: number) {
  if (kind !== 'daily') return now + duration(spec);
  const [hours, minutes] = spec.split(':').map(Number);
  const next = new Date(now);
  if (next.setHours(hours, minutes, 0, 0) <= now) {
    next.setTime(now);
    next.setDate(next.getDate() + 1);
    next.setHours(hours, minutes, 0, 0);
  }
  return next.getTime();
}

function afterFire(routine: Routine, now: number) {
  if (routine.kind !== 'every') return nextFrom(routine.kind, routine.spec, now);
  const step = duration(routine.spec);
  // Keep the cadence, skipping slots missed while the event loop was asleep.
  return routine.nextRunAt + (Math.floor((now - routine.nextRunAt) / step) + 1) * step;
}

const isTimestamp = (n: number) => Number.isSafeInteger(n) && Math.abs(n) <= maxTimestamp;
const isLabel = (s: unknown): s is string => typeof s === 'string' && s.trim().length > 0 && s.length <= 60;
const isPrompt = (s: unknown): s is string => typeof s === 'string' && s.trim().length > 0 && s.length <= 4000;

function isRoutine(r: Routine | null) {
  if (!r || typeof r.id !== 'string' || !idPattern.test(r.id) || !isLabel(r.name) || !isPrompt(r.prompt) ||
      typeof r.spec !== 'string' || !isTimestamp(r.createdAt) || !isTimestamp(r.nextRunAt) ||
      (r.lastRunAt !== undefined && !isTimestamp(r.lastRunAt)) || !Number.isSafeInteger(r.runs) || r.runs < 0 ||
      typeof r.paused !== 'boolean') return false;
  if (r.kind === 'daily') return dailyPattern.test(r.spec);
  const ms = duration(r.spec);
  if (r.kind === 'every') return ms >= minute && ms <= 24 * hour;
  return r.kind === 'once' && Number.isSafeInteger(ms) && ms >= 0 && ms <= maxTimestamp;
}

function readStore(file: string): Store {
  try {
    const store = JSON.parse(readFileSync(file, 'utf8')) as Store | null;
    if (store?.version === 1 && Number.isSafeInteger(store.nextId) && store.nextId >= 1 && store.nextId <= maxId + 1 &&
        Array.isArray(store.routines) && store.routines.length <= maxRoutines && store.routines.every(isRoutine) &&
        new Set(store.routines.map(({ id }) => id)).size === store.routines.length &&
        store.routines.every(({ id }) => Number(id.slice(1)) < store.nextId)) return store;
  } catch {
    // Leave unreadable or invalid stores alone until the next mutation.
  }
  return { version: 1, nextId: 1, routines: [] };
}

function writeStore(file: string, store: Store) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 });
    renameSync(temp, file);
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch { /* Preserve the write error. */ }
    throw error;
  }
}

function localTime(at: number) {
  const date = new Date(at);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

function addRoutine(params: ToolParams, id: string, now: number): Routine {
  const { name, prompt, every, at, in: delay } = params;
  if ([every, at, delay].filter((spec) => spec !== undefined).length !== 1) {
    throw new Error('Provide exactly one of every, at, or in.');
  }
  if (!isLabel(name)) throw new Error('Provide a name of 1–60 characters.');
  if (!isPrompt(prompt)) throw new Error('Provide a prompt of 1–4000 characters.');
  const kind = every !== undefined ? 'every' : at !== undefined ? 'daily' : 'once';
  const spec = every ?? at ?? delay;
  if (typeof spec !== 'string') throw new Error('The schedule spec must be text.');
  if (kind === 'daily' && !dailyPattern.test(spec)) throw new Error('Use local HH:MM for at.');
  if (kind === 'every' && !(duration(spec) >= minute && duration(spec) <= 24 * hour)) {
    throw new Error('Use an every interval from 1m to 24h (units s, m, h).');
  }
  const nextRunAt = nextFrom(kind, spec, now);
  if (!isTimestamp(nextRunAt)) throw new Error('Use a valid in delay with units s, m, h.');
  return { id, name, prompt, kind, spec, createdAt: now, nextRunAt, runs: 0, paused: false };
}

export default function schedule(pi: Pi) {
  const subagentDir = process.env.VOCS_CODE_SUBAGENT_DIR;
  const file = join(subagentDir ? dirname(subagentDir) : join(homedir(), '.pi', 'agent'), 'schedules.json');
  let store: Store = { version: 1, nextId: 1, routines: [] };
  const expired: string[] = [];
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let fires = Promise.resolve();

  function clear(id: string) {
    clearTimeout(timers.get(id));
    timers.delete(id);
  }

  function commit(next: Store) {
    writeStore(file, next);
    store = next;
  }

  function replace(routine: Routine) {
    return store.routines.map((r) => r.id === routine.id ? routine : r);
  }

  function without(id: string) {
    return store.routines.filter((r) => r.id !== id);
  }

  function arm(routine: Routine) {
    const { id, paused, nextRunAt } = routine;
    clear(id);
    if (paused) return;
    const timer = setTimeout(() => {
      fires = fires.then(() => {
        // Pause, remove and shutdown also invalidate callbacks already queued here.
        if (timers.get(id) !== timer) return;
        const now = Date.now();
        let next = routine;
        try {
          if (nextRunAt > now) return; // A clamped timer woke before the due time.
          if (routine.kind !== 'once' || routine.runs === 0) {
            pi.appendEntry('schedule-fire', { id, at: now });
            pi.sendUserMessage(routine.prompt, { deliverAs: 'followUp' });
            next = { ...routine, lastRunAt: now, runs: routine.runs + 1 };
          }
          if (routine.kind !== 'once') next.nextRunAt = afterFire(routine, now);
          commit({ ...store, routines: routine.kind === 'once' ? without(id) : replace(next) });
        } catch {
          // Keep the routine on a synchronous failure. A delivered one-shot can retry
          // persisting its deletion, but must not send the prompt again.
          next = { ...next, nextRunAt: routine.kind === 'once' && duration(routine.spec) === 0
            ? now + 1000 : afterFire(routine, now) };
          store = { ...store, routines: replace(next) };
          console.error(`schedule: could not finish firing ${id}`);
        } finally {
          if (timers.get(id) === timer) {
            const current = store.routines.find((r) => r.id === id);
            if (current) arm(current);
            else clear(id);
          }
        }
      });
    }, Math.max(1, Math.min(maxTimerDelay, nextRunAt - Date.now())));
    timer.unref();
    timers.set(id, timer);
  }

  function list() {
    const rows = store.routines.map(({ id, name, kind, spec, nextRunAt, runs, paused }) =>
      [id, name.replace(/[\s\x00-\x1f\x7f]+/g, ' '), `${kind} ${spec}`, paused ? '—' : localTime(nextRunAt), runs, paused ? 'yes' : 'no'].join('\t'));
    const lines = rows.length ? ['ID\tNAME\tSCHEDULE\tNEXT RUN (LOCAL)\tRUNS\tPAUSED', ...rows] : ['No scheduled routines.'];
    if (expired.length) lines.push(`Dropped expired one-shots: ${expired.splice(0).join(', ')}.`);
    return lines.join('\n');
  }

  pi.registerTool({
    name: 'schedule',
    label: 'Schedule routines',
    description: 'Add, list, remove, pause, or resume prompts scheduled for this Pi session.',
    promptSnippet: 'Schedule prompts on an interval, at a daily time, or after a delay.',
    promptGuidelines: [
      'Use schedule when the user asks to repeat work on an interval, at a daily time, or after a delay.',
      `Before using schedule, read ${skillPath()}.`
    ],
    parameters: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        action: { type: 'string', enum: actions },
        id: { type: 'string', pattern: idPattern.source, description: 'Routine ID for remove, pause, or resume' },
        name: { type: 'string', minLength: 1, maxLength: 60 },
        prompt: { type: 'string', minLength: 1, maxLength: 4000 },
        every: { type: 'string', pattern: durationPattern.source, description: 'Repeat interval, e.g. 15m (1m to 24h)' },
        at: { type: 'string', pattern: dailyPattern.source, description: 'Daily local time, e.g. 09:00' },
        in: { type: 'string', pattern: durationPattern.source, description: 'One-shot delay, e.g. 45m' }
      }
    },
    execute(_id, params) {
      const { action, id } = params;
      if (action === 'list') return result(list());
      if (action === 'add') {
        if (store.routines.length >= maxRoutines) throw new Error('At most 20 routines can be scheduled.');
        if (store.nextId > maxId) throw new Error('Routine IDs are exhausted for this session.');
        const routine = addRoutine(params, `s${store.nextId}`, Date.now());
        commit({ ...store, nextId: store.nextId + 1, routines: [...store.routines, routine] });
        arm(routine);
        return result(`Scheduled ${routine.id}: ${routine.name} (next run ${localTime(routine.nextRunAt)} local).`);
      }
      if (!id || !idPattern.test(id)) throw new Error('Provide a valid routine ID such as s1.');
      const routine = store.routines.find((r) => r.id === id);
      if (!routine) throw new Error(`No routine with ID ${id}.`);
      if (action === 'remove') {
        commit({ ...store, routines: without(id) });
        clear(id);
        return result(`Removed ${id}.`);
      }
      if (action !== 'pause' && action !== 'resume') throw new Error('Unknown schedule action.');
      const paused = action === 'pause';
      if (routine.paused === paused) return result(`${id} is already ${paused ? 'paused' : 'active'}.`);
      const next = { ...routine, paused,
        nextRunAt: paused ? routine.nextRunAt : nextFrom(routine.kind, routine.spec, Date.now()) };
      commit({ ...store, routines: replace(next) });
      arm(next);
      return result(`${paused ? 'Paused' : 'Resumed'} ${id}.`);
    }
  });
  pi.registerCommand('schedule', {
    description: 'List scheduled routines without starting a turn',
    handler: async (_args, ctx) => { ctx.ui.notify(list(), 'info'); }
  });
  pi.on('session_start', () => {
    store = readStore(file);
    const now = Date.now();
    store.routines = store.routines.filter((routine) => {
      if (routine.kind !== 'once') return true;
      if (routine.runs > 0) return false;
      if (routine.nextRunAt > now) return true;
      expired.push(routine.id);
      return false;
    });
    for (const routine of store.routines) {
      if (routine.kind !== 'once' && routine.nextRunAt <= now) {
        routine.nextRunAt = nextFrom(routine.kind, routine.spec, now);
      }
      arm(routine);
    }
  });
  pi.on('session_shutdown', () => {
    for (const id of timers.keys()) clear(id);
  });
}

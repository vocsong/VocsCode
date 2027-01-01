/**
 * What was using the PC when the window lagged. Each reported delay (src/main/diag.ts for this
 * process, `app:diag` for the window) asks for one snapshot of CPU and memory in
 * `logs/diagnostics.jsonl`, and the same line is written every few minutes so slow growth shows.
 *
 * It only holds numbers and program names: no command lines, paths, conversation or account data.
 * Everything is read in this process or was already sampled by the process tracker, so a busy PC is
 * never given one more process to start.
 */
import os from 'node:os';
import { splitCommandLine, type ProcessList, type TrackedProcess } from '../shared/processes';
import type { DiagnosticMeta, DiagnosticsLogger } from './diagnostics';
import { describeError, type Logger } from './log';

/** CPU use is measured from a mark this far back or up to twice as far. */
const MARK_MS = 5_000;
/** A mark younger than this says too little about what led up to the delay. */
const MIN_WINDOW_MS = 2_000;
const MIN_GAP_MS = 10_000;
const SAMPLE_MS = 5 * 60_000;
/** An older sample of the started processes does not say what runs now. */
const MAX_STARTED_AGE_MS = 60_000;
/** The PC is slow for a moment after it wakes, and was going to sleep a moment before. */
const SLEEP_SLACK_MS = 5_000;
/** Nobody waits this long for a frozen window. It is a sleep the system did not announce. */
const MAX_REAL_DELAY_MS = 10 * 60_000;
const TOP_GROUPS = 3;

/** The part of Electron's `ProcessMetric` this reads. */
export interface AppProcess {
  pid: number;
  type: string;
  creationTime: number;
  cpu: { cumulativeCPUUsage?: number };
  memory: { workingSetSize: number };
}

export interface LagSources {
  /** Sessions with a live harness. */
  runningSessions: () => number;
  /** The process tracker's last sample, never a new one. */
  startedProcesses: () => ProcessList | undefined;
}

interface Mark {
  at: number;
  idle: number;
  total: number;
  /** CPU seconds each of the app's own processes had used. */
  app: Map<string, number>;
}

const mb = (bytes: number): number => Math.round(bytes / 2 ** 20);
const tenth = (n: number): number => Math.round(n * 10) / 10;
const processId = (p: AppProcess): string => `${p.pid}:${p.creationTime}`;

function cpuTimes(): { idle: number; total: number } {
  let idle = 0;
  let total = 0;
  for (const { times } of os.cpus()) {
    idle += times.idle;
    total += times.idle + times.user + times.nice + times.sys + times.irq;
  }
  return { idle, total };
}

/** Electron's process types in the words the log uses. */
function appPart(type: string): 'main' | 'window' | 'gpu' | 'helpers' {
  if (type === 'Browser') return 'main';
  if (type === 'Tab') return 'window';
  return type === 'GPU' ? 'gpu' : 'helpers';
}

function isGitnexusIndex({ command }: TrackedProcess): boolean {
  if (!command || !/gitnexus/i.test(command)) return false;
  const argv = splitCommandLine(command);
  return argv.includes('analyze') && argv.some((arg) => arg !== 'analyze' && /gitnexus/i.test(arg));
}

/** What the sessions, terminals and the app itself started, as totals and the largest programs. */
function startedUsage(list: ProcessList | undefined, now: number): DiagnosticMeta {
  if (!list || now - list.sampledAt > MAX_STARTED_AGE_MS) return {};
  const groups = new Map<string, { name: string; count: number; cpu: number; memory: number }>();
  let cpu = 0;
  let memory = 0;
  for (const p of list.processes) {
    const name = p.name.split(/[\\/]/).pop() || 'unknown';
    const group = groups.get(name) ?? { name, count: 0, cpu: 0, memory: 0 };
    group.count++;
    group.cpu += p.cpu ?? 0;
    group.memory += p.memory ?? 0;
    cpu += p.cpu ?? 0;
    memory += p.memory ?? 0;
    groups.set(name, group);
  }
  const top = (key: 'cpu' | 'memory', show: (n: number) => string): string => [...groups.values()]
    .sort((a, b) => b[key] - a[key]).slice(0, TOP_GROUPS)
    .map((g) => `${g.name} x${g.count} ${show(g[key])}`).join(', ');
  return {
    startedAgeMs: now - list.sampledAt,
    startedCount: list.processes.length,
    startedCpu: tenth(cpu),
    startedMb: mb(memory),
    startedTopCpu: top('cpu', (n) => `${tenth(n)}%`),
    startedTopMb: top('memory', (n) => `${mb(n)}MB`),
    gitnexusIndex: list.processes.some(isGitnexusIndex)
  };
}

export class LagRecorder {
  /** The last two, oldest first. */
  private marks: Mark[] = [];
  private lastAt = -Infinity;
  private lastSleepAt = -Infinity;
  private sources?: LagSources;

  constructor(
    private readonly diagnostics: Pick<DiagnosticsLogger, 'emit'>,
    private readonly log: Logger,
    private readonly appProcesses: () => AppProcess[]
  ) {}

  /** Known only once the sessions are up; a delay before that is recorded without them. */
  attach(sources: LagSources): void {
    this.sources = sources;
  }

  start(): { stop(): void } {
    this.guard(() => this.mark());
    const marks = setInterval(() => this.guard(() => this.mark()), MARK_MS);
    const samples = setInterval(() => this.guard(() => this.write('periodic')), SAMPLE_MS);
    marks.unref();
    samples.unref();
    return { stop: () => { clearInterval(marks); clearInterval(samples); } };
  }

  /** The system said it goes to sleep, or that it woke. */
  slept(): void {
    this.lastSleepAt = Date.now();
  }

  /** Whether a delay of `ms` that ends now has the PC's sleep in it. */
  sleptDuring(ms: number): boolean {
    return ms > MAX_REAL_DELAY_MS || Date.now() - ms <= this.lastSleepAt + SLEEP_SLACK_MS;
  }

  /** One snapshot for a delay that was just reported, unless there was one moments ago. */
  record(trigger: string, ms: number): void {
    const now = Date.now();
    if (now - this.lastAt < MIN_GAP_MS) return;
    this.lastAt = now;
    this.guard(() => this.write(trigger, ms));
  }

  /** Most callers are timers, where anything thrown would end the app. */
  private guard(fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.log('warn', `usage snapshot failed: ${describeError(error)}`);
    }
  }

  private mark(): void {
    const app = new Map(this.appProcesses().map((p) => [processId(p), p.cpu.cumulativeCPUUsage ?? 0]));
    this.marks = [...this.marks.slice(-1), { at: Date.now(), ...cpuTimes(), app }];
  }

  private write(trigger: string, ms?: number): void {
    const began = performance.now();
    const now = Date.now();
    const from = this.marks.findLast((mark) => now - mark.at >= MIN_WINDOW_MS);
    const metrics = this.appProcesses();
    const heap = process.memoryUsage();
    const memory = { main: heap.rss, window: 0, gpu: 0, helpers: 0 };
    for (const p of metrics) {
      const part = appPart(p.type);
      if (part !== 'main') memory[part] += p.memory.workingSetSize * 1024; // Electron counts in KB
    }
    const meta: DiagnosticMeta = {
      trigger,
      pcThreads: os.availableParallelism(),
      ...(from ? this.cpuSince(from, now, metrics) : {}),
      pcFreeMb: mb(os.freemem()),
      pcTotalMb: mb(os.totalmem()),
      mainRssMb: mb(memory.main),
      mainHeapMb: mb(heap.heapUsed),
      mainHeapTotalMb: mb(heap.heapTotal),
      mainExternalMb: mb(heap.external),
      windowMb: mb(memory.window),
      gpuMb: mb(memory.gpu),
      helpersMb: mb(memory.helpers),
      ...(this.sources ? { sessionsRunning: this.sources.runningSessions() } : {}),
      ...startedUsage(this.sources?.startedProcesses(), now)
    };
    meta.costMs = tenth(performance.now() - began);
    this.diagnostics.emit({ level: 'info', subsystem: 'host', event: 'host.usage', ...(ms === undefined ? {} : { durationMs: ms }), meta });
  }

  /** Shares of the whole PC's CPU, 0 to 100, as the Processes panel shows them. */
  private cpuSince(from: Mark, now: number, metrics: AppProcess[]): DiagnosticMeta {
    const { idle, total } = cpuTimes();
    const used = { main: 0, window: 0, gpu: 0, helpers: 0 };
    for (const p of metrics) {
      const before = from.app.get(processId(p)) ?? (p.creationTime >= from.at ? 0 : undefined);
      if (before !== undefined) used[appPart(p.type)] += Math.max(0, (p.cpu.cumulativeCPUUsage ?? 0) - before);
    }
    const share = (seconds: number): number => tenth(seconds * 100_000 / (now - from.at) / os.availableParallelism());
    return {
      windowMs: now - from.at,
      pcCpu: total > from.total ? tenth(100 * (1 - (idle - from.idle) / (total - from.total))) : null,
      mainCpu: share(used.main),
      windowCpu: share(used.window),
      gpuCpu: share(used.gpu),
      helpersCpu: share(used.helpers)
    };
  }
}
